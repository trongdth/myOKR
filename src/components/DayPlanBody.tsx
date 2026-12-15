import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { Check, Plus, ChevronRight } from 'lucide-react';

const RING_RADIUS = 46;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const WEEKDAY_INITIALS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
import {
  getLocalDateString,
  computeFocusStreak,
  generateId,
  assignTaskKeyResults,
  loadTasks,
  type PomodoroTask,
  type PomodoroSettings,
  type DailyRecord,
} from '../lib/pomodoro-storage';
import {
  copyGoalsToMonth,
  countMonthGoals,
  createGoal,
  cycleDisplayName,
  getMonthLabel,
  loadKeyResults,
  type KeyResult,
  type Objective,
  type OKRCycle,
  type WeeklyReview,
} from '../lib/okr-storage';
import { setHabitTick, computeHabitStreaks, type Habit } from '../lib/habit-storage';
import {
  buildTodayList,
  loadTodayPlan,
  saveTodayPlan,
  clearTodayPlan,
  getDailyPomodoroBudget,
  getMaxTaskBudgetShare,
  getEffectiveTaskShare,
  getCompletedPomodorosToday,
  rankTasks,
  todaysSlice,
  type ScoredTask,
} from '../lib/today-focus';
import {
  applySnooze,
  formatDayLabel,
  selectDriftNudge,
  snoozeKey,
  type DriftNudge,
  type SnoozeState,
} from '../lib/drift-nudge';
import {
  COLD_START_PROMPT,
  DRIFT_PROMPT,
  REVIEW_PROMPT,
  pickSlotPrompt,
  pinnedPrompt,
  recordDismissed,
  recordHandled,
  recordRescued,
  recordShown,
  slotCandidates,
  type SlotPromptId,
  type SlotState,
} from '../lib/prompt-slot';
import {
  activeOneChange,
  hideOneChange,
  lastWeekStatus,
  recordReviewDismissed,
  recordReviewShown,
  selectReviewNudge,
  type LastWeekState,
  type ReviewNudge,
  type ReviewNudgeState,
} from '../lib/review-nudge';
import {
  copySourceCycle,
  dismissColdStart,
  finishSetup,
  formatFirstMove,
  habitTicksCountFrom,
  hideFirstMove,
  offersTaskRescue,
  recordColdStartShown,
  rescueTaskGoesFirst,
  selectColdStart,
  shouldAutoOpenSetup,
  starterTargetKr,
  stepFirstMove,
  type ColdStartNudge,
  type FirstWinState,
} from '../lib/first-win';
import { todayCycleMonth } from '../lib/month-cycle';
import { newStarterTask } from '../lib/kr-rescue';
import {
  loadFirstWinState,
  loadReviewNudgeState,
  loadSlot,
  loadSnoozes,
  saveFirstWinState,
  saveReviewNudgeState,
  saveSlot,
  saveSnoozes,
} from '../lib/prompt-store';
import {
  clampPct,
  computeCyclePaceSnapshot,
  toLocalDateKey,
  PACE_STATUS_CLASS,
  PACE_STATUS_LABEL,
} from '../lib/pace';
import { loadPaceInputs } from '../lib/pace-inputs';
import { updateAutomergeDoc } from '../lib/automerge-storage';
import { ignoreHeldActivation, preferredScrollBehavior } from '../lib/a11y';
import {
  clearPendingObjectiveFocus,
  navigateToSection,
  requestObjectiveFocus,
} from '../lib/navigation';
import { useDayRollover } from '../hooks/useDayRollover';
import { useSession } from './session/SessionProvider';
import NowCard from './today/NowCard';
import UpNextCard from './today/UpNextCard';
import DriftNudgeStrip from './today/DriftNudgeStrip';
import ColdStartStrip from './today/ColdStartStrip';
import ReviewNudgeStrip from './today/ReviewNudgeStrip';
import OneChangeLine from './today/OneChangeLine';
import FirstMoveLine from './today/FirstMoveLine';
import FirstWinSetup, { type FirstWinClose, type FirstWinGoalDone, type FirstWinGoalInput } from './today/FirstWinSetup';
import NothingQueuedCard from './today/NothingQueuedCard';
import CycleEmptyState from './today/CycleEmptyState';
import LoadingState from './shared/LoadingState';
import '../styles/today.css';

/** The prompts this view can show in the slot, highest priority first (RFC 0004, RFC 0003, RFC 0002). */
const SLOT_PRIORITY: readonly SlotPromptId[] = [COLD_START_PROMPT, REVIEW_PROMPT, DRIFT_PROMPT];

/** The prompt a strip is showing, drift or cold-start: they share one rescue handler set (RFC 0004). */
type RescueView =
  | { promptId: typeof DRIFT_PROMPT; nudge: DriftNudge }
  | { promptId: typeof COLD_START_PROMPT; nudge: ColdStartNudge };
/** How long the confirmation stays where the strip was. */
const SLOT_CONFIRM_MS = 5000;

/** The Current cycle footer: last week's review status, never a count (RFC 0003). */
const REVIEW_FOOTER: Record<LastWeekState, string> = {
  due: 'Last week is ready to review',
  draft: "Finish last week's review",
  reviewed: 'Last week reviewed',
  not_eligible: 'Weekly review',
};

/**
 * The reordered visible queue, then any planned id that is not shown yet (for
 * example a task queued a moment ago that `displayed` has not caught up with),
 * so a promote or reorder never drops it from today's plan.
 */
function mergeShownOrder(shown: ScoredTask[], planned: string[]): string[] {
  const ids = shown.map(t => t.id);
  return [...ids, ...planned.filter(id => !ids.includes(id))];
}

/**
 * Put a task first in the planned ids (it becomes NOW), or right after NOW when a
 * focus session is running or paused (that session's task stays NOW). A task that
 * is already planned moves.
 */
function withTaskFirst(planned: string[], taskId: string, afterNow: boolean): string[] {
  const rest = planned.filter(id => id !== taskId);
  return afterNow && rest.length > 0 ? [rest[0], taskId, ...rest.slice(1)] : [taskId, ...rest];
}

interface DayPlanBodyProps {
  /** Incremented by the Focus shell when the Plan-day modal commits — the
   *  modal has already saved the new TodayPlan; this reloads from it (no
   *  reset, so the accepted order is honored exactly). */
  acceptSignal: number;
  onStartTask: (taskId: string) => void;
  onGoToTasks: () => void;
}

/** The Day plan tab body — the daily dashboard. Rendered inside the Focus shell
 *  (header + tab strip live in FocusApp); this owns the dashboard data + logic. */
export default function DayPlanBody({ acceptSignal, onStartTask, onGoToTasks }: DayPlanBodyProps) {
  const {
    tasks: sessionTasks,
    history: sessionHistory,
    settings: sessionSettings,
    isLoading: sessionLoading,
    activeTaskId: sessionActiveTaskId,
    sessionType,
    isRunning: sessionRunning,
    sessionStartedAt,
    addTask,
  } = useSession();
  // The task being focused on: running now, or paused after being started
  // today. A pause left from an earlier day, or a selection that never
  // started, does not count as acting on its key result (either can sit in
  // the restored timer state for days).
  const focusStartedToday = !!sessionStartedAt && toLocalDateKey(sessionStartedAt) === getLocalDateString();
  const sessionFocusTaskId = sessionActiveTaskId && sessionType === 'focus' && (sessionRunning || focusStartedToday)
    ? sessionActiveTaskId
    : null;

  const [displayed, setDisplayed] = useState<ScoredTask[]>([]);
  const [activeTaskCount, setActiveTaskCount] = useState(0);
  const [tasks, setTasks] = useState<PomodoroTask[]>([]);
  const [keyResults, setKeyResults] = useState<KeyResult[]>([]);
  const [objectives, setObjectives] = useState<Objective[]>([]);
  const [activeCycle, setActiveCycle] = useState<OKRCycle | null>(null);
  const [habits, setHabits] = useState<Habit[]>([]);
  const [history, setHistory] = useState<DailyRecord[]>([]);
  const [reviews, setReviews] = useState<WeeklyReview[]>([]);
  const [settings, setSettings] = useState<PomodoroSettings | null>(null);
  const [cycles, setCycles] = useState<OKRCycle[]>([]);
  const [skippedIds, setSkippedIds] = useState<string[]>([]);
  // The local day `displayed` and `skippedIds` belong to; after midnight they
  // are yesterday's until compute() rebuilds them.
  const [planDate, setPlanDate] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  // RFC 0002 shared prompt slot: today's record, the snooze ladder, and the
  // short confirmation that replaces the strip after an action.
  const [slotState, setSlotState] = useState<SlotState>(() => loadSlot());
  const [snoozes, setSnoozes] = useState<SnoozeState>(() => loadSnoozes());
  // RFC 0003: the weekly review prompt's shown days, Not this week, and the
  // week whose One change line is hidden.
  const [reviewState, setReviewState] = useState<ReviewNudgeState>(() => loadReviewNudgeState());
  // State first, then the device-local write (rule 3): the stores never throw.
  const persistSlot = useCallback((next: SlotState) => {
    setSlotState(next);
    saveSlot(next);
  }, []);
  const persistReviewState = useCallback((next: ReviewNudgeState) => {
    setReviewState(next);
    saveReviewNudgeState(next);
  }, []);
  // Closing myOKR only hides it to the tray, where Day plan stays mounted: a
  // prompt counts as shown only while someone can see the window.
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const onVisibility = () => setPageVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  const [slotConfirm, setSlotConfirm] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [rescueBusy, setRescueBusy] = useState(false);
  const [highlightHabitId, setHighlightHabitId] = useState<string | null>(null);
  // While the starter form is open the strip keeps the prompt it opened with (drift
  // or cold-start), so a sync or a spent budget cannot swap or remove it mid-typing.
  const [lockedRescue, setLockedRescue] = useState<RescueView | null>(null);
  // RFC 0004: First-Win setup, the device-local state behind it and the cold-start
  // prompt, and the empty plan's starter form.
  const [firstWin, setFirstWin] = useState<FirstWinState>(() => loadFirstWinState());
  const firstWinRef = useRef(firstWin);
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupOrigin, setSetupOrigin] = useState<'auto' | 'manual'>('auto');
  // The user typed or saved something in setup: a sync that brings goals in must not close it.
  const setupTouchedRef = useRef(false);
  const autoOpenDecidedRef = useRef(false);
  const [emptyPlanText, setEmptyPlanText] = useState('');
  const [emptyPlanBusy, setEmptyPlanBusy] = useState(false);
  const [copying, setCopying] = useState(false);
  const copyingRef = useRef(false);
  // The first-win state has one owner: every change goes through an updater here,
  // so an effect and a click in the same commit cannot overwrite each other (R9).
  // State first, then the device-local write (rule 3): the store never throws.
  const persistFirstWin = useCallback((update: (s: FirstWinState) => FirstWinState) => {
    const next = update(firstWinRef.current);
    if (next === firstWinRef.current) return;
    firstWinRef.current = next;
    setFirstWin(next);
    saveFirstWinState(next);
  }, []);
  // Local date that drives same-day state; moves at local midnight and when the
  // window comes back, so a strip computed yesterday never acts on today.
  const [todayKey, setTodayKey] = useState(() => getLocalDateString());
  const todayKeyRef = useRef(todayKey);
  const mountedRef = useRef(true);
  const computeSeqRef = useRef(0);
  const sessionEpochRef = useRef(0);
  const sessionLiveRef = useRef({
    loading: sessionLoading,
    tasks: sessionTasks,
    history: sessionHistory,
    settings: sessionSettings,
  });
  sessionLiveRef.current = {
    loading: sessionLoading,
    tasks: sessionTasks,
    history: sessionHistory,
    settings: sessionSettings,
  };
  const prevSessionSyncRef = useRef<{
    tasks: PomodoroTask[];
    history: DailyRecord[];
    settings: PomodoroSettings;
  } | null>(null);
  const okrStateRef = useRef({
    activeCycle,
    objectives,
    keyResults,
    habits,
    reviews,
  });
  okrStateRef.current = { activeCycle, objectives, keyResults, habits, reviews };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Click-to-reorder selection in the UP NEXT list (Prioritize-style: click to
  // select, click another task to place the selected one before it).
  const [selectedUpNextId, setSelectedUpNextId] = useState<string | null>(null);

  const compute = useCallback(async (opts: { reset?: boolean; shuffleTies?: boolean } = {}) => {
    const seq = ++computeSeqRef.current;
    const startSessionEpoch = sessionEpochRef.current;
    try {
      const {
        tasks: loadedTasks,
        keyResults: krs,
        objectives: objs,
        activeCycle: cyc,
        cycles: loadedCycles,
        settings: sett,
        habits: loadedHabits,
        history: loadedHistory,
        reviews: loadedReviews,
        todayStr: loadedToday,
        paceSnapshot: loadedSnapshot,
      } = await loadPaceInputs();
      if (!mountedRef.current || seq !== computeSeqRef.current) return;

      // If SessionProvider completed/updated in-place while loadPaceInputs() was
      // in flight, combine the fresh OKR slices with the newer session slices
      // without discarding either side.
      const liveSession = sessionLiveRef.current;
      const useLiveSession = !liveSession.loading && sessionEpochRef.current !== startSessionEpoch;
      const effectiveTasks = useLiveSession ? liveSession.tasks : loadedTasks;
      const effectiveHistory = useLiveSession ? liveSession.history : loadedHistory;
      const effectiveSettings = useLiveSession ? liveSession.settings : sett;
      const effectiveSnapshot = useLiveSession
        ? computeCyclePaceSnapshot(
            cyc,
            objs,
            krs,
            {
              tasks: effectiveTasks,
              history: effectiveHistory,
              habits: loadedHabits,
              reviews: loadedReviews,
              focusDurationMinutes: effectiveSettings.focusDuration,
            },
            loadedToday,
          )
        : loadedSnapshot;

      // Active task count is all uncompleted tasks, matching the Tasks screen
      // single source of truth for active tasks.
      setActiveTaskCount(effectiveTasks.filter(t => !t.isCompleted).length);
      setActiveCycle(cyc);
      setCycles(loadedCycles);
      setTasks(effectiveTasks);

      // Keep all KRs (not active-cycle-only) so rolled-over tasks linked to a
      // prior cycle's KR retain their confidence and subtitle (ADR-0012).
      // The Current cycle panel scopes via computeCyclePaceSnapshot.
      setKeyResults(krs);
      setObjectives(objs);
      setSettings(effectiveSettings);
      setHabits(loadedHabits);
      setHistory(effectiveHistory);
      setReviews(loadedReviews);

      const todayCompleted = getCompletedPomodorosToday(effectiveHistory);

      if (opts.reset) clearTodayPlan();
      const savedPlan = opts.reset ? null : loadTodayPlan();
      const { picked, plan } = buildTodayList(effectiveTasks, krs, effectiveSettings, savedPlan, {
        ...opts,
        completedToday: todayCompleted,
        krPaceMap: effectiveSnapshot.krPaceMap,
      });
      saveTodayPlan(plan);
      setSkippedIds(plan.skippedIds);
      setPlanDate(plan.date);
      setDisplayed(picked);
    } finally {
      // Only the latest active compute() clears initial loading so a superseded run
      // never reveals half-hydrated state while a newer compute() is in flight.
      if (mountedRef.current && seq === computeSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    compute().catch(err => {
      console.error('Failed to compute today list:', err);
    });
  }, [compute]);

  useEffect(() => {
    const handleSync = () => {
      compute().catch(err => {
        console.error('Failed to recompute today list on sync:', err);
      });
    };
    window.addEventListener('myokr-data-synced', handleSync);
    window.addEventListener('myokr-reviews-changed', handleSync);
    return () => {
      window.removeEventListener('myokr-data-synced', handleSync);
      window.removeEventListener('myokr-reviews-changed', handleSync);
    };
  }, [compute]);

  // Keep Day plan live when SessionProvider completes a Pomodoro in-place
  // without broadcasting myokr-data-synced.
  useEffect(() => {
    if (sessionLoading) return;
    const prev = prevSessionSyncRef.current;
    if (!prev) {
      prevSessionSyncRef.current = {
        tasks: sessionTasks,
        history: sessionHistory,
        settings: sessionSettings,
      };
      return;
    }
    if (
      prev.tasks === sessionTasks
      && prev.history === sessionHistory
      && prev.settings === sessionSettings
    ) {
      return;
    }
    prevSessionSyncRef.current = {
      tasks: sessionTasks,
      history: sessionHistory,
      settings: sessionSettings,
    };
    sessionEpochRef.current += 1;
    if (isLoading) return;

    setTasks(sessionTasks);
    setHistory(sessionHistory);
    setSettings(sessionSettings);
    setActiveTaskCount(sessionTasks.filter(t => !t.isCompleted).length);

    const okr = okrStateRef.current;
    const liveSnapshot = computeCyclePaceSnapshot(
      okr.activeCycle,
      okr.objectives,
      okr.keyResults,
      {
        tasks: sessionTasks,
        history: sessionHistory,
        habits: okr.habits,
        reviews: okr.reviews,
        focusDurationMinutes: sessionSettings.focusDuration,
      },
      getLocalDateString(),
    );
    const { picked, plan } = buildTodayList(sessionTasks, okr.keyResults, sessionSettings, loadTodayPlan(), {
      completedToday: getCompletedPomodorosToday(sessionHistory),
      krPaceMap: liveSnapshot.krPaceMap,
    });
    saveTodayPlan(plan);
    setSkippedIds(plan.skippedIds);
    setPlanDate(plan.date);
    setDisplayed(picked);
  }, [sessionLoading, isLoading, sessionTasks, sessionHistory, sessionSettings]);

  // "Plan day" modal committed — it already saved the plan; reload from it.
  // No reset/shuffle: the accepted order is the plan, exactly as committed.
  useEffect(() => {
    if (acceptSignal > 0) {
      compute().catch(err => {
        console.error('Failed to reload day plan after accept:', err);
      });
    }
  }, [acceptSignal, compute]);

  const handleStart = (taskId: string) => {
    onStartTask(taskId);
  };

  const handleSkip = (taskId: string) => {
    const today = getLocalDateString();
    const existing = loadTodayPlan();
    const baseIds = existing && existing.date === today
      ? existing.taskIds
      : displayed.map(t => t.id);
    const baseSkipped = existing && existing.date === today ? existing.skippedIds : [];
    saveTodayPlan({
      date: today,
      taskIds: baseIds.filter(id => id !== taskId),
      skippedIds: baseSkipped.includes(taskId) ? baseSkipped : [...baseSkipped, taskId],
    });
    compute().catch(err => {
      console.error('Failed to recompute today list after skip:', err);
    });
  };

  const handlePromoteToNow = (promoteIdx: number) => {
    if (promoteIdx <= 0 || promoteIdx >= displayed.length) return;
    const newDisplayed = [...displayed];
    const [promoted] = newDisplayed.splice(promoteIdx, 1);
    newDisplayed.unshift(promoted);

    setDisplayed(newDisplayed);

    const plan = loadTodayPlan();
    if (plan) {
      saveTodayPlan({
        ...plan,
        taskIds: mergeShownOrder(newDisplayed, plan.taskIds),
      });
    }
  };

  // Click-to-reorder: click selects; clicking a different task swaps positions
  // of the selected task and target task. Persists the order.
  const handleUpNextCardClick = (taskId: string) => {
    if (selectedUpNextId && selectedUpNextId !== taskId) {
      const selectedIdx = displayed.findIndex(t => t.id === selectedUpNextId);
      const targetIdx = displayed.findIndex(t => t.id === taskId);
      if (selectedIdx === -1 || targetIdx === -1) {
        setSelectedUpNextId(null);
        return;
      }
      const newDisplayed = [...displayed];
      const temp = newDisplayed[selectedIdx];
      newDisplayed[selectedIdx] = newDisplayed[targetIdx];
      newDisplayed[targetIdx] = temp;
      setDisplayed(newDisplayed);
      const plan = loadTodayPlan();
      if (plan) saveTodayPlan({ ...plan, taskIds: mergeShownOrder(newDisplayed, plan.taskIds) });
      setSelectedUpNextId(null);
    } else {
      setSelectedUpNextId(selectedUpNextId === taskId ? null : taskId);
    }
  };

  // The click decides the target state from what the user sees, then sets it
  // idempotently in place (rule 11): never `d.habits = [...]` from this view's
  // possibly stale array, which would orphan another device's edits on merge.
  const handleToggleHabitToday = (habitId: string) => {
    const todayStr = getLocalDateString();
    const habit = habits.find(h => h.id === habitId);
    if (!habit) return;
    const ticked = !habit.ticks.includes(todayStr);
    setHabits(prev => prev.map(h => (h.id === habitId
      ? {
        ...h,
        ticks: ticked ? [...h.ticks, todayStr].sort() : h.ticks.filter(t => t !== todayStr),
        updatedAt: new Date().toISOString(),
      }
      : h)));
    setHabitTick(habitId, todayStr, ticked)
      .then(() => {
        window.dispatchEvent(new CustomEvent('myokr-data-synced'));
      })
      .catch(err => {
        console.error('Failed to save habit tick:', err);
      });
  };

  const handleNavigateToReview = () => {
    navigateToSection('weekly-review');
  };

  const handleNavigateToHabits = () => {
    navigateToSection('habits');
  };

  const handleNavigateToObjectives = () => {
    clearPendingObjectiveFocus();
    navigateToSection('objectives-progress');
  };

  const handleOpenObjective = (objectiveId: string) => {
    if (!activeCycle) {
      handleNavigateToObjectives();
      return;
    }
    requestObjectiveFocus(activeCycle.id, objectiveId);
  };

  const krMap = useMemo(() => new Map(keyResults.map(kr => [kr.id, kr])), [keyResults]);
  const objMap = useMemo(() => new Map(objectives.map(o => [o.id, o])), [objectives]);

  // Today's local date drives same-day computations and pace snapshot above early return.
  const todayStr = getLocalDateString();

  // Focus-day streak — the canonical definition shared with Analytics. A habit
  // tick on a non-focus day must not inflate the streak. See computeFocusStreak.
  const streakInfo = useMemo(() => computeFocusStreak(history), [history]);

  // Generate 7-day history for streak card day-squares ending on todayStr
  const last7Days = useMemo(() => {
    const [year, month, day] = todayStr.split('-').map(Number);
    return Array.from({ length: 7 }).map((_, i) => {
      const d = new Date(year, month - 1, day - (6 - i));
      const dateStr = getLocalDateString(d);
      const rec = history.find(r => r.date === dateStr);
      const count = rec?.completedPomodoros ?? 0;
      return {
        dateStr,
        count,
        isToday: i === 6,
        dayInitial: WEEKDAY_INITIALS[d.getDay()],
      };
    });
  }, [history, todayStr]);

  // Active cycle pace snapshot — identical math to Progress -> Objectives.
  const paceSnapshot = useMemo(
    () =>
      computeCyclePaceSnapshot(
        activeCycle,
        objectives,
        keyResults,
        {
          tasks,
          history,
          habits,
          reviews,
          focusDurationMinutes: settings?.focusDuration ?? 25,
        },
        todayStr,
      ),
    [activeCycle, objectives, keyResults, tasks, history, habits, reviews, settings?.focusDuration, todayStr],
  );

  // ===== RFC 0002: shared prompt slot + drift nudge =====

  // The local date of the slot's last action: a second click (or a stale
  // render) can never run a rescue twice on the same day.
  const slotActedRef = useRef<string | null>(null);

  /** A new local day: reload the day records and rebuild the plan. */
  const refreshDay = useCallback(() => {
    const key = getLocalDateString();
    if (key === todayKeyRef.current) return false;
    todayKeyRef.current = key;
    setTodayKey(key);
    setLockedRescue(null); // a starter form opened yesterday must not hold today's slot
    firstWinRef.current = loadFirstWinState();
    setFirstWin(firstWinRef.current);
    setSlotState(loadSlot());
    setSnoozes(loadSnoozes());
    setReviewState(loadReviewNudgeState());
    compute().catch(err => {
      console.error('Failed to recompute the day plan for a new day:', err);
    });
    return true;
  }, [compute]);

  // Re-derive the day at local midnight and when the window comes back, so a
  // strip computed yesterday never acts on today.
  useDayRollover(refreshDay);

  // Select only from fresh data: today's plan state, the loaded cycles, key
  // results and reviews, and a loaded session (a Session task restored late
  // would otherwise flip the pinned key result). The slot picks once a day, so
  // a prompt must never win just because a higher one's data was still loading.
  const slotReady = !isLoading && !sessionLoading && !!settings && planDate === todayStr;

  // Last week's review status drives the prompt and the Current cycle footer.
  const lastWeek = useMemo(
    () => lastWeekStatus({ todayISO: todayStr, cycles, objectives, keyResults, reviews }),
    [todayStr, todayKey, cycles, objectives, keyResults, reviews],
  );

  // This week's One change, from last week's finished review (not a prompt).
  const oneChange = useMemo(
    () => activeOneChange(reviews, todayStr, reviewState),
    [reviews, todayStr, todayKey, reviewState],
  );

  // The prompts the slot may show today, in priority order (empty until ready).
  const slotPrompts = useMemo(
    () => (slotReady ? slotCandidates(slotState, todayStr, SLOT_PRIORITY) : []),
    [slotReady, slotState, todayStr, todayKey],
  );

  // RFC 0003: the weekly review prompt's offer for today.
  const reviewOffer = useMemo<ReviewNudge | null>(() => {
    if (!slotPrompts.includes(REVIEW_PROMPT)) return null;
    const pinnedToday = pinnedPrompt(slotState, todayStr)?.promptId === REVIEW_PROMPT;
    return selectReviewNudge(lastWeek, todayStr, reviewState, pinnedToday);
  }, [slotPrompts, slotState, todayStr, lastWeek, reviewState]);

  // What the rescue ladder reads, shared by the drift nudge, the cold-start
  // prompt and the empty plan's starter form.
  const rescueBase = useMemo(() => {
    if (!settings) return null;
    const ranked = rankTasks(tasks, keyResults, settings, skippedIds, { krPaceMap: paceSnapshot.krPaceMap });
    return {
      todayISO: todayStr,
      cycles,
      objectives,
      keyResults,
      tasks,
      history,
      plan: { taskIds: displayed.map(t => t.id), skippedIds },
      rankedOpenTaskIds: ranked.map(t => t.id),
      // The task being focused right now; a selection left in Session from an
      // earlier day must not hide its key result.
      activeTaskId: sessionFocusTaskId,
    };
  }, [settings, tasks, keyResults, skippedIds, paceSnapshot, todayStr, cycles, objectives, history, displayed, sessionFocusTaskId]);
  const budgetUsedUp = !!settings && getCompletedPomodorosToday(history) >= getDailyPomodoroBudget(settings);

  // RFC 0004: the cold-start prompt's offer for today.
  const coldStartOffer = useMemo<ColdStartNudge | null>(() => {
    if (!slotPrompts.includes(COLD_START_PROMPT) || !rescueBase || !activeCycle) return null;
    const pinned = pinnedPrompt(slotState, todayStr);
    return selectColdStart({
      ...rescueBase,
      cycle: activeCycle,
      snapshot: paceSnapshot,
      habits,
      state: firstWin,
      budgetUsedUp,
      setupOpen,
      pinnedKrId: pinned?.promptId === COLD_START_PROMPT ? pinned.krId : null,
    });
  }, [slotPrompts, rescueBase, activeCycle, slotState, todayStr, paceSnapshot, habits, firstWin, budgetUsedUp, setupOpen]);

  // RFC 0002: the drift nudge's offer for today.
  const driftOffer = useMemo<DriftNudge | null>(() => {
    if (!slotPrompts.includes(DRIFT_PROMPT) || !rescueBase || !activeCycle) return null;
    const pinned = pinnedPrompt(slotState, todayStr);
    return selectDriftNudge({
      ...rescueBase,
      snapshot: paceSnapshot,
      cycle: activeCycle,
      habits,
      reviews,
      budgetUsedUp,
      snoozes,
      pinnedKrId: pinned?.promptId === DRIFT_PROMPT ? pinned.krId : null,
    });
  }, [slotPrompts, rescueBase, activeCycle, slotState, todayStr, paceSnapshot, habits, reviews, budgetUsedUp, snoozes]);

  // The arbiter: the highest prompt with something to offer takes the slot.
  const slotPrompt = pickSlotPrompt(slotPrompts, {
    [COLD_START_PROMPT]: coldStartOffer,
    [REVIEW_PROMPT]: reviewOffer,
    [DRIFT_PROMPT]: driftOffer,
  });
  const coldStartNudge = slotPrompt === COLD_START_PROMPT ? coldStartOffer : null;
  const reviewNudge = slotPrompt === REVIEW_PROMPT ? reviewOffer : null;
  const driftNudge = slotPrompt === DRIFT_PROMPT ? driftOffer : null;
  const liveRescue: RescueView | null = coldStartNudge
    ? { promptId: COLD_START_PROMPT, nudge: coldStartNudge }
    : driftNudge
      ? { promptId: DRIFT_PROMPT, nudge: driftNudge }
      : null;

  // The first time a prompt shows today, pin it: the slot keeps it all day,
  // and when it stops qualifying nothing else takes its place. The review
  // prompt also counts the day toward its two showings for the week. Only a
  // visible window shows anything: a day spent hidden in the tray is not used.
  useEffect(() => {
    if (!pageVisible) return;
    if (coldStartNudge) {
      if (pinnedPrompt(slotState, coldStartNudge.dateISO)) return;
      persistSlot(recordShown(slotState, coldStartNudge.dateISO, COLD_START_PROMPT, coldStartNudge.krId));
      // The day counts toward its 3 shown days for the cycle.
      persistFirstWin(st => recordColdStartShown(st, coldStartNudge.month, coldStartNudge.dateISO));
    } else if (reviewNudge) {
      if (pinnedPrompt(slotState, reviewNudge.dateISO)) return;
      persistSlot(recordShown(slotState, reviewNudge.dateISO, REVIEW_PROMPT, null));
      persistReviewState(recordReviewShown(reviewState, reviewNudge));
    } else if (driftNudge && !pinnedPrompt(slotState, driftNudge.dateISO)) {
      persistSlot(recordShown(slotState, driftNudge.dateISO, DRIFT_PROMPT, driftNudge.krId));
    }
  }, [pageVisible, coldStartNudge, reviewNudge, driftNudge, slotState, reviewState, persistSlot, persistReviewState, persistFirstWin]);

  // The pinned prompt got acted on elsewhere, or stopped qualifying (a review
  // drafted or finished in Progress, a key result worked on): the slot is done
  // for the day, even if that later reverses (a habit unticked, another
  // Session task picked). Nothing else takes its place. An open starter form
  // keeps its prompt (drift or cold-start) on screen meanwhile.
  useEffect(() => {
    if (!slotReady) return;
    const pinned = pinnedPrompt(slotState, todayStr);
    if (!pinned || pinned.promptId === slotPrompt) return;
    if (lockedRescue && pinned.promptId === lockedRescue.promptId) return;
    persistSlot(recordHandled(slotState, todayStr));
  }, [slotReady, slotPrompt, lockedRescue, slotState, todayStr, persistSlot]);

  useEffect(() => {
    if (!slotConfirm) return;
    const t = setTimeout(() => {
      setSlotConfirm(null);
      setAnnouncement('');
      pendingFocusRef.current = null;
    }, SLOT_CONFIRM_MS);
    return () => clearTimeout(t);
  }, [slotConfirm]);

  useEffect(() => {
    if (!highlightHabitId) return;
    const t = setTimeout(() => setHighlightHabitId(null), SLOT_CONFIRM_MS);
    return () => clearTimeout(t);
  }, [highlightHabitId]);

  /** What the strip shows: the prompt its open starter form locked, else today's. */
  const shownRescue: RescueView | null = lockedRescue ?? liveRescue;

  /** Claim today's single slot action for a prompt computed on `dateISO`. */
  const claimSlotDay = (dateISO: string): 'ok' | 'stale' | 'used' => {
    if (refreshDay() || dateISO !== getLocalDateString()) return 'stale';
    if (slotActedRef.current === dateISO) return 'used';
    slotActedRef.current = dateISO;
    return 'ok';
  };

  /** Claim today's single slot action; false when stale or already used. */
  const claimSlotAction = (nudge: { dateISO: string }): boolean => {
    const claim = claimSlotDay(nudge.dateISO);
    if (claim === 'stale') setLockedRescue(null); // a form opened yesterday shows today's state instead
    return claim === 'ok';
  };

  // After an action the strip unmounts. Focus goes to Start focus, which may
  // only appear once the plan recomputes ('start'), or for actions that add
  // nothing to the plan to the empty plan's primary action ('any'). Never the
  // short-lived confirmation line.
  const pendingFocusRef = useRef<'start' | 'any' | 'set-goal' | null>(null);
  const tryPendingFocus = useCallback(() => {
    const mode = pendingFocusRef.current;
    if (!mode) return;
    // Cancel on a setup the user opened returns to the box that opened it.
    const opener = mode === 'set-goal' ? document.querySelector<HTMLElement>('[data-action="set-goal"]') : null;
    const start = document.querySelector<HTMLElement>('.today-btn-start');
    // The first control in the NOW area when there is no Start focus (First-Win, the empty plan's card).
    const fallback = mode !== 'start'
      ? document.querySelector<HTMLElement>('.first-win input, .today-nothing-queued input, .today-nothing-queued button')
      : null;
    const target = opener ?? start ?? fallback;
    if (target) {
      target.focus();
      // A focus that did not take (the page is inert behind the first-launch tour) stays pending: the 5-second
      // confirmation timer clears it, and the tour closing asks again.
      if (document.activeElement === target) pendingFocusRef.current = null;
    }
  }, []);

  // The first-launch tour is a modal: when it closes while no setup is open (a second device's goals arrived
  // meanwhile), focus would fall to the page body, so it goes to the first control in the NOW area.
  useEffect(() => {
    const onTourClosed = () => {
      if (document.querySelector('.first-win')) return; // the setup takes it
      if (document.activeElement && document.activeElement !== document.body) return;
      pendingFocusRef.current = 'any';
      requestAnimationFrame(tryPendingFocus);
    };
    window.addEventListener('myokr-walkthrough-closed', onTourClosed);
    return () => window.removeEventListener('myokr-walkthrough-closed', onTourClosed);
  }, [tryPendingFocus]);
  useEffect(() => {
    tryPendingFocus();
  }, [displayed, setupOpen, tryPendingFocus]);

  /**
   * Point at a habit's row and focus it. A row that has not rendered yet (the goal was just saved, and the
   * panels reload from the doc) is retried for a few frames, then focus goes to the first control in the NOW
   * area rather than the page body.
   */
  const focusHabitRow = (habitId: string, framesLeft = 12) => {
    const row = document.querySelector<HTMLElement>(`.today-habit-item[data-habit-id="${CSS.escape(habitId)}"]`);
    if (row) {
      row.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
      row.focus({ preventScroll: true }); // a plain focus() would cut the smooth scroll short
      return;
    }
    if (framesLeft > 0) {
      requestAnimationFrame(() => focusHabitRow(habitId, framesLeft - 1));
      return;
    }
    pendingFocusRef.current = 'any';
    tryPendingFocus();
  };

  const announce = (message: string, focus: 'start' | 'any' | 'set-goal' | null) => {
    setSlotConfirm(message);
    setAnnouncement(message);
    pendingFocusRef.current = focus;
    if (focus) requestAnimationFrame(tryPendingFocus);
  };

  /** A prompt's action was taken: the slot closes for the day. */
  const closeSlotAfterRescue = (dateISO: string, promptId: SlotPromptId) => {
    persistSlot(recordRescued(slotState, dateISO, promptId));
  };

  /** Today's planned ids as they stand (the saved plan, else what is shown). */
  const plannedIdsNow = (): string[] => {
    const existing = loadTodayPlan();
    return existing && existing.date === getLocalDateString() ? existing.taskIds : displayed.map(t => t.id);
  };

  /** Would these planned tasks exceed what is left of today's Pomodoro budget? */
  const overBudget = (taskIds: string[], extra?: PomodoroTask): boolean => {
    if (!settings) return false;
    const budget = getDailyPomodoroBudget(settings);
    const done = getCompletedPomodorosToday(history);
    const share = getEffectiveTaskShare(budget, done);
    const byId = new Map(tasks.map(t => [t.id, t]));
    if (extra) byId.set(extra.id, extra);
    const planned = taskIds.reduce((sum, id) => {
      const t = byId.get(id);
      return t && !t.isCompleted ? sum + todaysSlice(t, share) : sum;
    }, 0);
    return planned > Math.max(0, budget - done);
  };

  /**
   * Queue a task in today's plan: at the end by default (it becomes NOW only when
   * the plan is empty), or first with `front` (RFC 0004: the cold-start rescues
   * and First-Win's Start focus put the task that moves the key result at NOW; a
   * running or paused session keeps NOW). Never touches skippedIds: a skip is a
   * decision the strip never undoes.
   */
  /**
   * A focus session is running, or was started today and paused: it keeps NOW, so a cold-start task goes
   * right after it. A running break is not one (the next pomodoro is not started), though the timer is
   * running: with auto-start on a break follows every pomodoro.
   */
  const sessionBusy = sessionType === 'focus' && (sessionRunning || !!sessionFocusTaskId);

  const queueForToday = (taskId: string, opts: { front?: boolean } = {}) => {
    // An in-flight compute read the doc earlier; it must not save a plan
    // without this id. Invalidate it; the caller triggers a fresh one.
    computeSeqRef.current += 1;
    const today = getLocalDateString();
    const existing = loadTodayPlan();
    const base = existing && existing.date === today
      ? existing
      : { date: today, taskIds: displayed.map(t => t.id), skippedIds: [] as string[] };
    if (opts.front) {
      saveTodayPlan({ ...base, date: today, taskIds: withTaskFirst(base.taskIds, taskId, sessionBusy) });
    } else if (!base.taskIds.includes(taskId)) {
      saveTodayPlan({ ...base, date: today, taskIds: [...base.taskIds, taskId] });
    }
  };

  const handleRescueShowHabit = (habitId: string, habitName: string) => {
    const r = shownRescue;
    if (!r || !claimSlotAction(r.nudge)) return;
    closeSlotAfterRescue(r.nudge.dateISO, r.promptId);
    // The Habits panel always shows (an empty plan keeps its panels): point at the row.
    announce(`${habitName} is highlighted in Habits.`, null);
    setHighlightHabitId(habitId);
    requestAnimationFrame(() => focusHabitRow(habitId));
  };

  const handleRescueAddToToday = (taskId: string, taskTitle: string) => {
    const r = shownRescue;
    if (!r || !claimSlotAction(r.nudge)) return;
    const front = rescueTaskGoesFirst(r.promptId);
    const ids = plannedIdsNow();
    const over = overBudget(ids.includes(taskId) ? ids : [...ids, taskId]);
    queueForToday(taskId, { front });
    closeSlotAfterRescue(r.nudge.dateISO, r.promptId);
    const where = ids.length === 0 || (front && !sessionBusy) ? 'today' : 'Up next';
    announce(`Added "${taskTitle}" to ${where}${over ? ", over today's budget" : ''}.`, 'start');
    compute().catch(err => {
      console.error('Failed to recompute today list after a rescue:', err);
    });
  };

  /**
   * A write failed but may still have reached the live doc: the queue applies
   * the change before writing to disk, and the next successful write saves it.
   * Retry with a no-op change (the failed write set requiresFullSave, so this
   * is a full save) and say so if that fails too.
   */
  const retrySave = (label: string, failMessage: string) => {
    updateAutomergeDoc(`Retry saving ${label}`, () => {}).catch(err => {
      console.error(`Retrying the save of ${label} failed:`, err);
      announce(failMessage, null);
    });
  };

  /**
   * Store a new task (`addTask` updates the session's state once it is stored). A failed disk write can
   * still leave it in the live doc (it is saved with the next write): then carry on and say it is not
   * saved to disk yet, rather than invite a duplicate. Resolves false when nothing was stored.
   */
  const storeTask = async (task: PomodoroTask, what: string): Promise<boolean> => {
    try {
      await addTask(task);
      return true;
    } catch (err) {
      console.error(`Failed to add ${what}:`, err);
      if (!(await loadTasks()).some(t => t.id === task.id)) return false;
      retrySave(what, `Added "${task.title}", but it is not saved to disk yet.`);
      return true;
    }
  };

  /** Nothing was saved: give the slot back so the nudge can be used again. */
  const giveSlotBack = (slotBefore: SlotState, message: string) => {
    persistSlot(slotBefore);
    slotActedRef.current = null;
    announce(message, null);
    // The strip comes back: put focus on its first action, not the page body.
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.drift-nudge .drift-nudge-btn')?.focus());
  };

  const handleRescueMoveToCycle = (taskId: string, taskTitle: string) => {
    const r = shownRescue;
    if (!r || !claimSlotAction(r.nudge)) return;
    const krId = r.nudge.krId;
    const front = rescueTaskGoesFirst(r.promptId);
    const slotBefore = slotState;
    closeSlotAfterRescue(r.nudge.dateISO, r.promptId);
    announce(`Moved "${taskTitle}" to this cycle.`, front ? 'start' : 'any');
    // The cold-start prompt promises a session that moves the key result: once the task counts for
    // it, the task is NOW. Placed after the move, so a move that failed leaves the plan alone.
    const placeFirst = () => {
      if (!front) return;
      queueForToday(taskId, { front: true });
      compute().catch(err => {
        console.error('Failed to recompute today list after a rescue:', err);
      });
    };
    const isMoved = async () => (await loadTasks()).find(t => t.id === taskId)?.keyResultId === krId;
    void (async () => {
      try {
        // In place (rule 11); on success assignTaskKeyResults fires myokr-data-synced itself.
        await assignTaskKeyResults({ [taskId]: krId });
      } catch (err) {
        console.error('Failed to move the task to this cycle:', err);
        if (!(await isMoved())) {
          giveSlotBack(slotBefore, `Couldn't move "${taskTitle}". Try again.`);
          return;
        }
        // In the live doc but not on disk: refresh the views (the helper's own
        // event never fired) and retry the save.
        window.dispatchEvent(new CustomEvent('myokr-data-synced'));
        retrySave('the moved task', `Moved "${taskTitle}", but it is not saved to disk yet.`);
        placeFirst();
        return;
      }
      // A write that resolved is not a task that moved: the helper skips a task it cannot find (deleted
      // elsewhere), and still resolves. Trust the doc, not the promise.
      if (!(await isMoved())) {
        giveSlotBack(slotBefore, `Couldn't move "${taskTitle}". Try again.`);
        return;
      }
      placeFirst();
    })();
  };

  const handleRescueStarterTask = (title: string) => {
    const r = shownRescue; // the prompt the form locked when it opened
    if (!r) return;
    const nudge = r.nudge;
    if (!keyResults.some(kr => kr.id === nudge.krId)) {
      setLockedRescue(null);
      announce('That key result no longer exists.', 'any');
      return;
    }
    if (!claimSlotAction(nudge)) return;
    setLockedRescue(null);
    const front = rescueTaskGoesFirst(r.promptId);
    const task = newStarterTask({ id: generateId(), title, keyResultId: nudge.krId });
    const ids = plannedIdsNow();
    const over = overBudget([...ids, task.id], task);
    // Rule 3: act on the click first. Then persist in order, because
    // buildTodayList drops plan ids it cannot find in `tasks`: store the task
    // (session state follows), queue its id, then fire one sync event.
    setRescueBusy(true);
    const slotBefore = slotState;
    closeSlotAfterRescue(nudge.dateISO, r.promptId);
    const where = ids.length === 0 || (front && !sessionBusy) ? 'today' : 'Up next';
    announce(`Added "${title}" to ${where}${over ? ", over today's budget" : ''}.`, 'start');
    void (async () => {
      try {
        if (await storeTask(task, 'the starter task')) {
          queueForToday(task.id, { front });
          window.dispatchEvent(new CustomEvent('myokr-data-synced'));
        } else {
          giveSlotBack(slotBefore, `Couldn't save "${title}". Try again.`);
        }
      } finally {
        setRescueBusy(false);
      }
    })();
  };

  const handleDriftNotToday = () => {
    const r = shownRescue;
    if (!r || r.promptId !== DRIFT_PROMPT) return;
    const nudge = r.nudge;
    if (!claimSlotAction(nudge)) return;
    const nextSnoozes = applySnooze(snoozes, nudge.cycleId, nudge.krId, nudge.dateISO);
    setSnoozes(nextSnoozes);
    saveSnoozes(nextSnoozes);
    const nextSlot = recordDismissed(slotState, nudge.dateISO, DRIFT_PROMPT);
    persistSlot(nextSlot);
    const until = nextSnoozes.entries[snoozeKey(nudge.cycleId, nudge.krId)]?.snoozeUntil;
    // The third dismissal in a row pauses drift nudges for a week: say so.
    const message = nextSlot.weeklyUntil
      ? `Nudges pause until ${formatDayLabel(nextSlot.weeklyUntil)}.`
      : `${nudge.krTitle} is hidden until ${until ? formatDayLabel(until) : 'tomorrow'}.`;
    announce(message, 'any');
  };

  /** RFC 0004: Not this cycle ends the cold-start prompt for the month; the slot closes for today. */
  const handleColdNotThisCycle = () => {
    const r = shownRescue;
    if (!r || r.promptId !== COLD_START_PROMPT || !claimSlotAction(r.nudge)) return;
    persistFirstWin(st => dismissColdStart(st, r.nudge.month));
    persistSlot(recordDismissed(slotState, r.nudge.dateISO, COLD_START_PROMPT));
    announce('No start reminder this cycle.', 'any');
  };

  // RFC 0003: Start review (or Continue review, Review last week) closes the
  // slot for the day and opens the Weekly review, whose default selection is
  // the most recent finished week: last week.
  const handleReviewStart = () => {
    const nudge = reviewNudge;
    if (!nudge || claimSlotDay(nudge.dateISO) !== 'ok') return;
    closeSlotAfterRescue(nudge.dateISO, REVIEW_PROMPT);
    navigateToSection('weekly-review');
  };

  /** Not this week: the slot closes for the day and the prompt stays silent until a new last week. */
  const handleReviewNotThisWeek = () => {
    const nudge = reviewNudge;
    if (!nudge || claimSlotDay(nudge.dateISO) !== 'ok') return;
    persistReviewState(recordReviewDismissed(reviewState, nudge));
    persistSlot(recordDismissed(slotState, nudge.dateISO, REVIEW_PROMPT));
    announce('No review reminder this week.', 'any');
  };

  /** Hide this week's One change line; focus moves on so it never drops to the page body. */
  const handleHideOneChange = () => {
    persistReviewState(hideOneChange(reviewState, getLocalDateString()));
    pendingFocusRef.current = 'any';
    requestAnimationFrame(tryPendingFocus);
  };

  // ===== RFC 0004: First-Win setup, Copy, the empty plan's starter, the first-progress line =====

  // "This month" is the cycle that holds today's week, which can already be next
  // month in the last days of one (month-cycle.ts).
  const todayMonth = useMemo(() => todayCycleMonth(todayStr), [todayStr]);
  const todayMonthName = getMonthLabel(todayMonth.month);
  const copySource = useMemo(
    () => copySourceCycle(cycles, objectives, todayMonth.month, todayMonth.year),
    [cycles, objectives, todayMonth],
  );

  // First-Win opens by itself once the data is in, for a user with no objectives
  // and no tasks at all who has not skipped it. Decided once per mount, before
  // paint, so the card it replaces never shows first.
  useLayoutEffect(() => {
    if (!slotReady || autoOpenDecidedRef.current) return;
    autoOpenDecidedRef.current = true;
    if (shouldAutoOpenSetup({ objectives: objectives.length, tasks: tasks.length, state: firstWin })) {
      setSetupOrigin('auto');
      setSetupOpen(true);
    }
  }, [slotReady, objectives.length, tasks.length, firstWin]);

  // An untouched setup that opened by itself closes when goals arrive by sync, and says so. Focus moves to the
  // first control that is left in the NOW area only if it was in the setup (or nowhere): a user who is typing
  // somewhere else keeps their place.
  useEffect(() => {
    if (setupOpen && setupOrigin === 'auto' && !setupTouchedRef.current && objectives.length > 0) {
      const active = document.activeElement;
      const lost = !active || active === document.body || !!active.closest('.first-win');
      setSetupOpen(false);
      announce('Your goals arrived from sync. Setup closed.', lost ? 'any' : null);
    }
  }, [setupOpen, setupOrigin, objectives.length]);

  /** The goal as the doc holds it, for when a write failed but may still have reached the live doc. */
  const storedGoal = async (goal: FirstWinGoalInput): Promise<FirstWinGoalDone | null> => {
    const kr = (await loadKeyResults()).find(k => k.id === goal.keyResultId);
    return kr ? { krId: kr.id, krTitle: kr.title, mode: kr.completionMode, habitId: kr.habitId ?? null } : null;
  };

  /** Step 1: the cycle (when the month has none), the objective, the key result and, for a habit, the habit. */
  const handleSetupCreateGoal = async (goal: FirstWinGoalInput): Promise<FirstWinGoalDone | null> => {
    setupTouchedRef.current = true;
    // Latched when step 1 is submitted, so a half-finished setup never reopens by itself and the cold-start
    // prompt stays quiet today even if the user leaves before step 2 (R15: setup handled the day).
    persistFirstWin(st => finishSetup(st, getLocalDateString()));
    const { month, year } = todayCycleMonth(getLocalDateString()); // the month at save time, not at open time
    let done: FirstWinGoalDone | null = null;
    try {
      const res = await createGoal({ month, year }, {
        objectiveId: goal.objectiveId,
        keyResultId: goal.keyResultId,
        habitId: goal.habitId,
        objective: { title: goal.objectiveTitle },
        keyResult: { title: goal.krTitle, mode: goal.mode, targetValue: goal.targetValue, currentValue: goal.currentValue },
        habit: goal.habitName ? { name: goal.habitName } : undefined,
      });
      if (res) done = { krId: res.keyResult.id, krTitle: res.keyResult.title, mode: res.keyResult.completionMode, habitId: res.habit?.id ?? null };
    } catch (err) {
      console.error('Failed to save the first goal:', err);
      // A failed disk write can still leave the goal in the live doc (it is saved
      // with the next write). If it is there, carry on rather than invite a duplicate.
      done = await storedGoal(goal);
      if (done) retrySave('the first goal', 'The goal is saved here, but not to disk yet.');
    }
    if (done) window.dispatchEvent(new CustomEvent('myokr-data-synced')); // every screen reloads
    return done;
  };

  /** Step 2: the first task. Start focus puts it at NOW and starts the session; Save for later goes to the end of Up next. */
  const handleSetupCreateTask = async ({ taskId, title, krId, start }: { taskId: string; title: string; krId: string; start: boolean }): Promise<boolean> => {
    // Read before the task joins the plan, or "today" would read as "Up next".
    const planWasEmpty = plannedIdsNow().length === 0;
    // Store first: buildTodayList drops plan ids it cannot find in `tasks`, and a session needs the task.
    if (!(await storeTask(newStarterTask({ id: taskId, title, keyResultId: krId }), 'the first task'))) return false;
    queueForToday(taskId, { front: start });
    window.dispatchEvent(new CustomEvent('myokr-data-synced'));
    // Start focus opens Session from the card itself, once it has closed (FirstWinSetup.onStartTask).
    if (!start) announce(`Added "${title}" to ${planWasEmpty ? 'today' : 'Up next'}.`, 'start');
    return true;
  };

  /** The setup ended: skipped, a goal with no second step, or the first task saved. */
  const handleSetupClose = (how: FirstWinClose, goal: FirstWinGoalDone | null, opts: { saving?: boolean } = {}) => {
    const origin = setupOrigin;
    setSetupOpen(false);
    setupTouchedRef.current = false;
    persistFirstWin(st => finishSetup(st, getLocalDateString()));
    if (how === 'goal' && goal?.habitId) {
      // A habit goal has no second step: its row in Habits is where the first tick happens.
      const habitId = goal.habitId;
      const today = getLocalDateString();
      const cycleMonth = todayCycleMonth(today);
      // A tick counts only inside the cycle's calendar month, and in the last days of a month the
      // cycle is already next month's: say when the first tick counts rather than invite one that will not.
      announce(
        habitTicksCountFrom(today, cycleMonth)
          ? `Goal saved. Ticks for this habit count from 1 ${getMonthLabel(cycleMonth.month)}.`
          : 'Goal saved. Tick your habit in Habits when it is done today.',
        null,
      );
      setHighlightHabitId(habitId);
      requestAnimationFrame(() => focusHabitRow(habitId));
    } else if (how === 'goal') {
      announce('Goal saved.', 'any');
    } else if (how === 'skip') {
      if (opts.saving) {
        // Leaving never waits on a save: it still lands, so do not say it did not happen.
        announce(goal ? 'Goal saved. Your first step is still being saved.' : 'Setup closed. Your goal is still being saved.', 'any');
      } else if (goal) {
        announce('Goal saved. No first step added.', 'any');
      } else if (origin === 'manual') {
        announce('Setup cancelled.', 'set-goal'); // back to the Set a goal that opened it
      } else {
        announce('Setup skipped.', 'any');
      }
    }
  };

  const handleSetGoal = () => {
    setupTouchedRef.current = false;
    setSetupOrigin('manual');
    setSetupOpen(true);
  };

  /** Copy last goals into this month: the month and the source are read at click time, from the doc's own lists. */
  const handleCopyGoals = async () => {
    if (copyingRef.current) return;
    const { month, year } = todayCycleMonth(getLocalDateString());
    const source = copySourceCycle(cycles, objectives, month, year);
    if (!source) return;
    copyingRef.current = true;
    setCopying(true);
    const copiedMessage = (n: number) => `Copied ${n} ${n === 1 ? 'goal' : 'goals'} from ${getMonthLabel(source.month)}.`;
    try {
      const res = await copyGoalsToMonth(source.id, month, year);
      if (res.status === 'copied') announce(copiedMessage(res.copied), 'any');
      else if (res.status === 'refused') announce(res.reason === 'has-goals' ? 'That month already has goals.' : 'That cycle has no goals to copy.', 'any');
      else announce('That cycle is gone.', 'any');
    } catch (err) {
      console.error('Failed to copy the goals:', err);
      // A failed disk write can still leave the copy in the live doc (it is saved with the next
      // write). If it is there, the card shows it rather than offering Copy a second time.
      const copied = await countMonthGoals(month, year);
      if (copied > 0) {
        announce(copiedMessage(copied), 'any');
        retrySave('the copied goals', `${copiedMessage(copied)} They are not saved to disk yet.`);
      } else {
        announce("Couldn't copy the goals. Try again.", 'any');
      }
    } finally {
      window.dispatchEvent(new CustomEvent('myokr-data-synced')); // show what the doc holds now
      copyingRef.current = false;
      setCopying(false);
    }
  };

  // The empty plan's starter form adds a task for the first key result a task can move.
  const starterTarget = useMemo(
    () => (rescueBase && activeCycle
      ? starterTargetKr({ ...rescueBase, cycle: activeCycle, snapshot: paceSnapshot, habits, snoozes })
      : null),
    [rescueBase, activeCycle, paceSnapshot, habits, snoozes],
  );

  const handleEmptyPlanStarter = (title: string) => {
    if (!starterTarget || emptyPlanBusy) return;
    const task = newStarterTask({ id: generateId(), title, keyResultId: starterTarget.krId });
    setEmptyPlanBusy(true);
    setEmptyPlanText('');
    announce(`Added "${title}" to today.`, 'start');
    void (async () => {
      try {
        if (await storeTask(task, 'the first step')) {
          queueForToday(task.id, { front: true });
          window.dispatchEvent(new CustomEvent('myokr-data-synced'));
        } else {
          setEmptyPlanText(title); // nothing was saved: give the text back
          announce(`Couldn't save "${title}". Try again.`, null);
        }
      } finally {
        setEmptyPlanBusy(false);
      }
    })();
  };

  // The first-progress line. What it needs, without the state it keeps.
  const firstMoveInput = useMemo(() => ({
    todayISO: todayStr,
    cycle: activeCycle,
    snapshot: paceSnapshot,
    keyResults,
    habits,
    ctx: { tasks, history, habits, reviews, focusDurationMinutes: settings?.focusDuration ?? 25 },
  }), [todayStr, activeCycle, paceSnapshot, keyResults, habits, tasks, history, reviews, settings?.focusDuration]);

  // Only a visible window records anything: a move that happened while the
  // window sat hidden in the tray would otherwise use its line up unseen. The
  // step is a pure function of the latest state, so it never overwrites a change.
  useEffect(() => {
    if (!slotReady || !pageVisible) return;
    persistFirstWin(latest => stepFirstMove({ ...firstMoveInput, state: latest }).state);
  }, [slotReady, pageVisible, firstMoveInput, persistFirstWin]);

  const firstMoveLine = useMemo(
    () => (slotReady && pageVisible ? stepFirstMove({ ...firstMoveInput, state: firstWin }).line : null),
    [slotReady, pageVisible, firstMoveInput, firstWin],
  );

  const handleHideFirstMove = () => {
    persistFirstWin(hideFirstMove);
    pendingFocusRef.current = 'any';
    requestAnimationFrame(tryPendingFocus);
  };

  if (isLoading || !settings) return <LoadingState className="today-container" />;

  const budget = getDailyPomodoroBudget(settings);
  const maxShare = getMaxTaskBudgetShare(budget);

  const nowTask = displayed.length > 0 ? displayed[0] : null;
  const upNextTasks = displayed.length > 1 ? displayed.slice(1) : [];

  const nowKr = nowTask?.keyResultId ? krMap.get(nowTask.keyResultId) : undefined;
  const nowObj = nowKr ? objMap.get(nowKr.objectiveId) : undefined;

  const todayRecord = history.find(r => r.date === todayStr);
  const completedToday = todayRecord?.completedPomodoros ?? 0;
  const sessionsLeft = Math.max(0, budget - completedToday);

  const habitsTickedTodayCount = habits.filter(h => h.ticks.includes(todayStr)).length;

  const remainingBacklogCount = Math.max(0, activeTaskCount - displayed.length);
  const cycleLabel = activeCycle ? cycleDisplayName(activeCycle) : `${todayMonthName} cycle`;

  return (
    <div className="today-dashboard" data-slot-ready={slotReady}>
      {/* Persistent polite live region: announcements survive the strip unmounting. */}
      <div className="today-live-region" role="status" aria-live="polite">{announcement}</div>

      {/* Shared prompt slot: one prompt per day, above everything, including the
          empty plan. RFC 0004's cold-start prompt, else RFC 0003's weekly review
          prompt, else RFC 0002's drift nudge. */}
      {slotConfirm && <div className="prompt-slot-confirm">{slotConfirm}</div>}
      {reviewNudge ? (
        <ReviewNudgeStrip
          key={`${reviewNudge.dateISO}:${reviewNudge.weekStart}`}
          nudge={reviewNudge}
          onReview={handleReviewStart}
          onNotThisWeek={handleReviewNotThisWeek}
        />
      ) : shownRescue ? (
        (() => {
          const handlers = {
            busy: rescueBusy,
            onFormOpenChange: (open: boolean) => {
              setLockedRescue(open ? shownRescue : null);
              if (!open && !liveRescue) {
                // Only the lock kept the strip on screen: it unmounts now, so focus
                // needs a stable target rather than the page body.
                pendingFocusRef.current = 'any';
                requestAnimationFrame(tryPendingFocus);
              }
            },
            onShowHabit: handleRescueShowHabit,
            onAddToToday: handleRescueAddToToday,
            onMoveToCycle: handleRescueMoveToCycle,
            onAddStarterTask: handleRescueStarterTask,
          };
          return shownRescue.promptId === COLD_START_PROMPT ? (
            <ColdStartStrip
              key={`${shownRescue.nudge.dateISO}:${shownRescue.nudge.krId}`}
              nudge={shownRescue.nudge}
              onNotThisCycle={handleColdNotThisCycle}
              {...handlers}
            />
          ) : (
            <DriftNudgeStrip
              key={`${shownRescue.nudge.dateISO}:${shownRescue.nudge.krId}`}
              nudge={shownRescue.nudge}
              onNotToday={handleDriftNotToday}
              {...handlers}
            />
          );
        })()
      ) : null}

      {/* RFC 0004: the day the first key result moves, one quiet line under the slot. */}
      {firstMoveLine && <FirstMoveLine text={formatFirstMove(firstMoveLine)} onHide={handleHideFirstMove} />}

      {/* RFC 0003: this week's One change, a quiet line under the slot. */}
      {oneChange && <OneChangeLine text={oneChange} onHide={handleHideOneChange} />}

      {/* The panels always render (RFC 0004): an empty plan keeps Today, Habits and
          Current cycle. The NOW area is First-Win setup when it is open, else the
          NOW task, else the empty plan's card. */}
      <section className="today-body">
            {setupOpen ? (
              <FirstWinSetup
                monthName={todayMonthName}
                dismissLabel={setupOrigin === 'auto' ? 'Skip' : 'Cancel'}
                sessionActive={sessionBusy}
                onCreateGoal={handleSetupCreateGoal}
                onCreateTask={handleSetupCreateTask}
                onStartTask={handleStart}
                onClose={handleSetupClose}
                onAnnounce={(message, opts) => (opts?.visible ? announce(message, null) : setAnnouncement(message))}
                onTouched={() => { setupTouchedRef.current = true; }}
              />
            ) : nowTask ? (
              <NowCard
                task={nowTask}
                kr={nowKr}
                objective={nowObj}
                maxShare={maxShare}
                onStart={() => handleStart(nowTask.id)}
                onSkip={() => handleSkip(nowTask.id)}
              />
            ) : slotReady ? (
              // Only once the day's data is in: before that the plan may not be empty, and a
              // brand-new user would see this card for a moment before First-Win opens.
              <NothingQueuedCard
                target={starterTarget ? { krTitle: starterTarget.krTitle } : null}
                value={emptyPlanText}
                onChange={setEmptyPlanText}
                busy={emptyPlanBusy}
                onAddTask={handleEmptyPlanStarter}
                onGoToTasks={onGoToTasks}
                stepAside={offersTaskRescue(shownRescue?.nudge.rescue ?? null)}
              />
            ) : null}

            {/* Daily progress: pomodoros completed today vs the daily budget */}
            <div className="today-hero-stat-card area-plan">
              <div className="today-stat-label">Today</div>
              <div className="today-pomo-ring-container">
                <div className="today-pomo-ring-wrap">
                  <svg className="today-pomo-ring-svg" width="112" height="112" viewBox="0 0 112 112">
                    <circle cx="56" cy="56" r={RING_RADIUS} fill="none" stroke="rgba(255,255,255,.07)" strokeWidth="8" />
                    <circle
                      cx="56"
                      cy="56"
                      r={RING_RADIUS}
                      fill="none"
                      stroke="var(--color-primary)"
                      strokeWidth="8"
                      strokeLinecap="round"
                      strokeDasharray={RING_CIRCUMFERENCE}
                      strokeDashoffset={RING_CIRCUMFERENCE * (1 - Math.min(1, completedToday / Math.max(1, budget)))}
                      transform="rotate(-90 56 56)"
                    />
                  </svg>
                  <div className="today-pomo-ring-content">
                    <div className="today-stat-value">
                      {completedToday}<span className="today-pomo-budget">/{budget}</span>
                    </div>
                    <div className="today-stat-subtext">pomos</div>
                  </div>
                </div>
                <div className="today-stat-foot">
                  {sessionsLeft === 0
                    ? 'Daily target reached'
                    : `${sessionsLeft} session${sessionsLeft > 1 ? 's' : ''} left today`}
                </div>
              </div>
            </div>

            {/* Streak Stat Card */}
            <div className="today-hero-stat-card area-streak">
              <div className="today-stat-label">Focus streak</div>
              <div className="today-streak-top">
                <div className="today-stat-val-row">
                  <span className="today-streak-badge">
                    <span className="today-streak-value today-stat-value">{streakInfo.current}</span>
                  </span>
                  <span className="today-stat-subtext">{streakInfo.current === 1 ? 'day' : 'days'}</span>
                </div>
                <div className="today-streak-best">
                  {streakInfo.best > 0 ? `Best ${streakInfo.best} ${streakInfo.best === 1 ? 'day' : 'days'}` : 'Complete a session to start'}
                </div>
              </div>
              <div className="today-streak-history">
                {last7Days.map((day) => (
                  <div key={day.dateStr} className="today-streak-day-col">
                    <div
                      className={`today-streak-day-square ${day.count > 0 ? 'filled' : (day.isToday ? 'today-pending' : 'empty')}`}
                      title={`${day.dateStr}: ${day.count} pomodoros`}
                    />
                    <span className={`today-streak-day-letter${day.isToday ? ' is-today' : ''}`}>
                      {day.dayInitial}
                    </span>
                  </div>
                ))}
              </div>
            </div>
            {/* Column 1: Up next */}
            <div className="today-card-panel area-upnext">
              <div className="today-panel-header">
                <div className="today-panel-title">Up next</div>
                <div className="today-panel-subtitle">Click to reorder</div>
              </div>

              {upNextTasks.length === 0 ? (
                <div className="today-panel-empty">
                  No more tasks queued for today.
                </div>
              ) : (
                <div className="today-upnext-list">
                  {upNextTasks.map((task, idx) => {
                    const actualIndex = idx + 1; // index in `displayed` array
                    const kr = task.keyResultId ? krMap.get(task.keyResultId) : undefined;
                    const obj = kr ? objMap.get(kr.objectiveId) : undefined;

                    return (
                      <UpNextCard
                        key={task.id}
                        task={task}
                        kr={kr}
                        objective={obj}
                        rank={actualIndex + 1}
                        maxShare={maxShare}
                        selected={selectedUpNextId === task.id}
                        onCardClick={() => handleUpNextCardClick(task.id)}
                        onPromote={() => handlePromoteToNow(actualIndex)}
                      />
                    );
                  })}
                </div>
              )}

              {remainingBacklogCount > 0 && (
                <div className="today-upnext-backlog-count">
                  + {remainingBacklogCount} more in the backlog
                </div>
              )}
            </div>

            {/* Column 2: Habits */}
            <div className="today-card-panel area-habits">
              <div className="today-panel-header">
                <div className="today-panel-title">
                  Habits <span className="today-panel-count">{habitsTickedTodayCount}/{habits.length}</span>
                </div>
                <button
                  onClick={handleNavigateToHabits}
                  className="today-icon-btn"
                  title="Manage habits"
                >
                  <Plus size={14} />
                </button>
              </div>

              {habits.length === 0 ? (
                <div className="today-panel-empty today-habits-empty">
                  <div>No habits tracked yet.</div>
                  <button
                    onClick={handleNavigateToHabits}
                    className="today-add-habit-link"
                  >
                    <Plus size={13} /> Add habit
                  </button>
                </div>
              ) : (
                <div className="today-habit-list">
                  {habits.map(habit => {
                    const isTicked = habit.ticks.includes(todayStr);
                    const streak = computeHabitStreaks(habit.ticks, todayStr);

                    return (
                      <button
                        key={habit.id}
                        data-habit-id={habit.id}
                        // Show habit focuses this toggle: a held Enter must not tick it.
                        onKeyDown={ignoreHeldActivation}
                        className={`today-habit-item ${!isTicked ? 'active-pending' : ''}${
                          highlightHabitId === habit.id ? ' drift-highlight' : ''
                        }`}
                        onClick={() => handleToggleHabitToday(habit.id)}
                      >
                        <div
                          className={`today-habit-check-box ${
                            isTicked ? 'checked' : 'unchecked'
                          }`}
                        >
                          {isTicked && <Check className="lucide-check" size={12} strokeWidth={3} />}
                        </div>

                        <span
                          className={`today-habit-name ${isTicked ? 'completed' : ''}`}
                        >
                          {habit.name}
                        </span>

                        {streak.current > 0 && (
                          <span className="today-habit-streak-pill">
                            {streak.current}d
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Column 3: Current cycle */}
            <div className="today-card-panel cycle-panel area-cycle">
              <div className="today-panel-header">
                <button
                  type="button"
                  className="today-panel-title today-cycle-title-btn"
                  title={cycleLabel}
                  onClick={handleNavigateToObjectives}
                >
                  {cycleLabel}
                </button>
                <span className="today-cycle-header-meta">
                  {activeCycle && paceSnapshot.markerPct > 0 && (
                    <span className="today-okr-pace-meta">Pace {paceSnapshot.markerPct}%</span>
                  )}
                  <span className="today-panel-pct">{paceSnapshot.rollupPct}%</span>
                </span>
              </div>

              {paceSnapshot.objectives.length === 0 ? (
                <CycleEmptyState
                  monthName={todayMonthName}
                  copyFrom={copySource ? getMonthLabel(copySource.month) : null}
                  copying={copying}
                  setupOpen={setupOpen}
                  onCopy={handleCopyGoals}
                  onSetGoal={handleSetGoal}
                />
              ) : (
                <>
                  <div className="today-okr-list">
                    {paceSnapshot.objectives.slice(0, 4).map(item => {
                      const statusClass = item.zero ? 'zero' : PACE_STATUS_CLASS[item.paceStatus];
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className="today-okr-item"
                          aria-label={`${item.title}, ${item.pct}%, ${PACE_STATUS_LABEL[item.paceStatus]}`}
                          title={`${item.title}: ${item.pct}% (${PACE_STATUS_LABEL[item.paceStatus]})`}
                          onClick={() => handleOpenObjective(item.id)}
                        >
                          <span className="today-okr-header-line">
                            <span className="today-okr-title">{item.title}</span>
                            <span className={`today-okr-pct ${statusClass}`}>
                              {item.pct}%
                            </span>
                          </span>
                          <span className="today-okr-progress-track">
                            <span
                              className={`today-okr-progress-fill ${statusClass}`}
                              style={{ width: `${clampPct(item.pct)}%` }}
                            />
                            {paceSnapshot.markerPct > 0 && (
                              <span
                                className="today-okr-pace-tick"
                                style={{
                                  left: `clamp(0px, calc(${clampPct(paceSnapshot.markerPct)}% - 0.5px), calc(100% - 1px))`,
                                }}
                              />
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  {paceSnapshot.objectives.length > 4 && (
                    <button
                      type="button"
                      className="today-okr-more-link"
                      onClick={handleNavigateToObjectives}
                    >
                      +{paceSnapshot.objectives.length - 4} more
                    </button>
                  )}
                </>
              )}

              <button type="button" className="today-review-callout" onClick={handleNavigateToReview}>
                <span>{REVIEW_FOOTER[lastWeek.state]}</span>
                <ChevronRight size={13} aria-hidden="true" />
              </button>
            </div>
      </section>
    </div>
  );
}
