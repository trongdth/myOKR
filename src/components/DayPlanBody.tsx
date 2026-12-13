import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Check, ClipboardList, Plus, ChevronRight } from 'lucide-react';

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
  cycleDisplayName,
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
  loadReviewNudgeState,
  loadSlot,
  loadSnoozes,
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
  requestHabitFocus,
  requestObjectiveFocus,
} from '../lib/navigation';
import { useSession } from './session/SessionProvider';
import NowCard from './today/NowCard';
import UpNextCard from './today/UpNextCard';
import DriftNudgeStrip from './today/DriftNudgeStrip';
import ReviewNudgeStrip from './today/ReviewNudgeStrip';
import OneChangeLine from './today/OneChangeLine';
import LoadingState from './shared/LoadingState';
import { EmptyState } from './shared/EmptyState';
import '../styles/today.css';

/**
 * The prompts this view can show in the slot, highest priority first (RFC 0004's
 * cold-start prompt goes in front when it ships).
 */
const SLOT_PRIORITY: readonly SlotPromptId[] = [REVIEW_PROMPT, DRIFT_PROMPT];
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
  const [driftBusy, setDriftBusy] = useState(false);
  const [highlightHabitId, setHighlightHabitId] = useState<string | null>(null);
  // While the starter form is open the strip keeps the nudge it opened with,
  // so a sync or a spent budget cannot swap or remove it mid-typing.
  const [lockedNudge, setLockedNudge] = useState<DriftNudge | null>(null);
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
    setLockedNudge(null); // a starter form opened yesterday must not hold today's slot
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
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const now = new Date();
      const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
      timer = setTimeout(() => {
        refreshDay();
        schedule();
      }, Math.max(1000, next.getTime() - now.getTime()));
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshDay();
    };
    schedule();
    window.addEventListener('focus', refreshDay);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('focus', refreshDay);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refreshDay]);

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

  // RFC 0002: the drift nudge's offer for today.
  const driftOffer = useMemo<DriftNudge | null>(() => {
    if (!slotPrompts.includes(DRIFT_PROMPT) || !settings || !activeCycle) return null;
    const pinned = pinnedPrompt(slotState, todayStr);
    const ranked = rankTasks(tasks, keyResults, settings, skippedIds, { krPaceMap: paceSnapshot.krPaceMap });
    return selectDriftNudge({
      todayISO: todayStr,
      snapshot: paceSnapshot,
      cycle: activeCycle,
      cycles,
      objectives,
      keyResults,
      tasks,
      habits,
      reviews,
      history,
      plan: { taskIds: displayed.map(t => t.id), skippedIds },
      rankedOpenTaskIds: ranked.map(t => t.id),
      // The task being focused right now; a selection left in Session from an
      // earlier day must not hide its key result.
      activeTaskId: sessionFocusTaskId,
      budgetUsedUp: getCompletedPomodorosToday(history) >= getDailyPomodoroBudget(settings),
      snoozes,
      pinnedKrId: pinned?.promptId === DRIFT_PROMPT ? pinned.krId : null,
    });
  }, [
    slotPrompts, settings, activeCycle, slotState, todayStr, tasks, keyResults, skippedIds,
    paceSnapshot, cycles, objectives, habits, reviews, history, displayed, sessionFocusTaskId, snoozes,
  ]);

  // The arbiter: the highest prompt with something to offer takes the slot.
  const slotPrompt = pickSlotPrompt(slotPrompts, { [REVIEW_PROMPT]: reviewOffer, [DRIFT_PROMPT]: driftOffer });
  const reviewNudge = slotPrompt === REVIEW_PROMPT ? reviewOffer : null;
  const driftNudge = slotPrompt === DRIFT_PROMPT ? driftOffer : null;

  // The first time a prompt shows today, pin it: the slot keeps it all day,
  // and when it stops qualifying nothing else takes its place. The review
  // prompt also counts the day toward its two showings for the week. Only a
  // visible window shows anything: a day spent hidden in the tray is not used.
  useEffect(() => {
    if (!pageVisible) return;
    if (reviewNudge) {
      if (pinnedPrompt(slotState, reviewNudge.dateISO)) return;
      persistSlot(recordShown(slotState, reviewNudge.dateISO, REVIEW_PROMPT, null));
      persistReviewState(recordReviewShown(reviewState, reviewNudge));
    } else if (driftNudge && !pinnedPrompt(slotState, driftNudge.dateISO)) {
      persistSlot(recordShown(slotState, driftNudge.dateISO, DRIFT_PROMPT, driftNudge.krId));
    }
  }, [pageVisible, reviewNudge, driftNudge, slotState, reviewState, persistSlot, persistReviewState]);

  // The pinned prompt got acted on elsewhere, or stopped qualifying (a review
  // drafted or finished in Progress, a key result worked on): the slot is done
  // for the day, even if that later reverses (a habit unticked, another
  // Session task picked). Nothing else takes its place. An open starter form
  // keeps its drift nudge on screen meanwhile.
  useEffect(() => {
    if (!slotReady) return;
    const pinned = pinnedPrompt(slotState, todayStr);
    if (!pinned || pinned.promptId === slotPrompt) return;
    if (pinned.promptId === DRIFT_PROMPT && lockedNudge) return;
    persistSlot(recordHandled(slotState, todayStr));
  }, [slotReady, slotPrompt, lockedNudge, slotState, todayStr, persistSlot]);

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

  /** What the strip shows: the nudge its open starter form locked, else today's. */
  const shownNudge = lockedNudge ?? driftNudge;

  /** Claim today's single slot action for a prompt computed on `dateISO`. */
  const claimSlotDay = (dateISO: string): 'ok' | 'stale' | 'used' => {
    if (refreshDay() || dateISO !== getLocalDateString()) return 'stale';
    if (slotActedRef.current === dateISO) return 'used';
    slotActedRef.current = dateISO;
    return 'ok';
  };

  /** Claim today's single slot action; false when stale or already used. */
  const claimSlotAction = (nudge: DriftNudge): boolean => {
    const claim = claimSlotDay(nudge.dateISO);
    if (claim === 'stale') setLockedNudge(null); // a form opened yesterday shows today's state instead
    return claim === 'ok';
  };

  // After an action the strip unmounts. Focus goes to Start focus, which may
  // only appear once the plan recomputes ('start'), or for actions that add
  // nothing to the plan to the empty plan's primary action ('any'). Never the
  // short-lived confirmation line.
  const pendingFocusRef = useRef<'start' | 'any' | null>(null);
  const tryPendingFocus = useCallback(() => {
    const mode = pendingFocusRef.current;
    if (!mode) return;
    const start = document.querySelector<HTMLElement>('.today-btn-start');
    const target = start ?? (mode === 'any' ? document.querySelector<HTMLElement>('.today-empty-wrap button') : null);
    if (target) {
      target.focus();
      pendingFocusRef.current = null;
    }
  }, []);
  useEffect(() => {
    tryPendingFocus();
  }, [displayed, tryPendingFocus]);

  const announce = (message: string, focus: 'start' | 'any' | null) => {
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
   * Queue a task at the end of today's plan (it becomes NOW only when the plan
   * is empty). Never touches skippedIds: the strip never undoes a skip.
   */
  const queueForToday = (taskId: string) => {
    // An in-flight compute read the doc earlier; it must not save a plan
    // without this id. Invalidate it; the caller triggers a fresh one.
    computeSeqRef.current += 1;
    const today = getLocalDateString();
    const existing = loadTodayPlan();
    const base = existing && existing.date === today
      ? existing
      : { date: today, taskIds: displayed.map(t => t.id), skippedIds: [] as string[] };
    if (!base.taskIds.includes(taskId)) {
      saveTodayPlan({ ...base, date: today, taskIds: [...base.taskIds, taskId] });
    }
  };

  const handleDriftShowHabit = (habitId: string, habitName: string) => {
    if (!shownNudge || !claimSlotAction(shownNudge)) return;
    closeSlotAfterRescue(shownNudge.dateISO, DRIFT_PROMPT);
    if (displayed.length === 0) {
      // An empty plan shows no Habits panel: the Habits screen points at the
      // row instead (this view unmounts, so no confirmation here).
      requestHabitFocus(habitId);
      return;
    }
    announce(`${habitName} is highlighted in Habits.`, null);
    setHighlightHabitId(habitId);
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`.today-habit-item[data-habit-id="${CSS.escape(habitId)}"]`);
      row?.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
      row?.focus({ preventScroll: true }); // a plain focus() would cut the smooth scroll short
    });
  };

  const handleDriftAddToToday = (taskId: string, taskTitle: string) => {
    if (!shownNudge || !claimSlotAction(shownNudge)) return;
    const ids = plannedIdsNow();
    const over = overBudget(ids.includes(taskId) ? ids : [...ids, taskId]);
    queueForToday(taskId);
    closeSlotAfterRescue(shownNudge.dateISO, DRIFT_PROMPT);
    const where = ids.length === 0 ? 'today' : 'Up next';
    announce(`Added "${taskTitle}" to ${where}${over ? ", over today's budget" : ''}.`, 'start');
    compute().catch(err => {
      console.error('Failed to recompute today list after a drift rescue:', err);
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

  /** Nothing was saved: give the slot back so the nudge can be used again. */
  const giveSlotBack = (slotBefore: SlotState, message: string) => {
    persistSlot(slotBefore);
    slotActedRef.current = null;
    announce(message, null);
    // The strip comes back: put focus on its first action, not the page body.
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.drift-nudge .drift-nudge-btn')?.focus());
  };

  const handleDriftMoveToCycle = (taskId: string, taskTitle: string) => {
    if (!shownNudge || !claimSlotAction(shownNudge)) return;
    const krId = shownNudge.krId;
    const slotBefore = slotState;
    closeSlotAfterRescue(shownNudge.dateISO, DRIFT_PROMPT);
    announce(`Moved "${taskTitle}" to this cycle.`, 'any');
    // In place (rule 11); on success assignTaskKeyResults fires myokr-data-synced itself.
    assignTaskKeyResults({ [taskId]: krId }).catch(async err => {
      console.error('Failed to move the task to this cycle:', err);
      const moved = (await loadTasks()).find(t => t.id === taskId)?.keyResultId === krId;
      if (!moved) {
        giveSlotBack(slotBefore, `Couldn't move "${taskTitle}". Try again.`);
        return;
      }
      // In the live doc but not on disk: refresh the views (the helper's own
      // event never fired) and retry the save.
      window.dispatchEvent(new CustomEvent('myokr-data-synced'));
      retrySave('the moved task', `Moved "${taskTitle}", but it is not saved to disk yet.`);
    });
  };

  const handleDriftStarterTask = (title: string) => {
    const nudge = shownNudge; // the key result the form locked when it opened
    if (!nudge) return;
    if (!keyResults.some(kr => kr.id === nudge.krId)) {
      setLockedNudge(null);
      announce('That key result no longer exists.', 'any');
      return;
    }
    if (!claimSlotAction(nudge)) return;
    setLockedNudge(null);
    const task: PomodoroTask = {
      id: generateId(),
      title,
      estimatedPomodoros: 1,
      completedPomodoros: 0,
      isCompleted: false,
      createdAt: new Date().toISOString(),
      category: 'do',
      bucket: 'today',
      keyResultId: nudge.krId,
      todos: [],
      comments: [],
    };
    const ids = plannedIdsNow();
    const over = overBudget([...ids, task.id], task);
    // Rule 3: act on the click first. Then persist in order, because
    // buildTodayList drops plan ids it cannot find in `tasks`: store the task
    // (session state follows), queue its id, then fire one sync event.
    setDriftBusy(true);
    const slotBefore = slotState;
    closeSlotAfterRescue(nudge.dateISO, DRIFT_PROMPT);
    const where = ids.length === 0 ? 'today' : 'Up next';
    announce(`Added "${title}" to ${where}${over ? ", over today's budget" : ''}.`, 'start');
    const finish = () => {
      queueForToday(task.id);
      window.dispatchEvent(new CustomEvent('myokr-data-synced'));
    };
    addTask(task)
      .then(finish)
      .catch(async err => {
        console.error('Failed to add the starter task:', err);
        // A failed disk write can still leave the task in the live doc (it is
        // saved with the next write). If it is there, finish the rescue rather
        // than invite a duplicate.
        const stored = (await loadTasks()).some(t => t.id === task.id);
        if (!stored) {
          giveSlotBack(slotBefore, `Couldn't save "${title}". Try again.`);
          return;
        }
        retrySave('the starter task', `Added "${title}", but it is not saved to disk yet.`);
        finish();
      })
      .finally(() => setDriftBusy(false));
  };

  const handleDriftNotToday = () => {
    const nudge = shownNudge;
    if (!nudge || !claimSlotAction(nudge)) return;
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
  const cycleLabel = activeCycle ? cycleDisplayName(activeCycle) : 'Current cycle';

  return (
    <div className="today-dashboard">
      {/* Persistent polite live region: announcements survive the strip unmounting. */}
      <div className="today-live-region" role="status" aria-live="polite">{announcement}</div>

      {/* Shared prompt slot: one prompt per day, above everything, including
          the empty plan. RFC 0003's weekly review prompt, else RFC 0002's
          drift nudge. */}
      {slotConfirm && <div className="prompt-slot-confirm">{slotConfirm}</div>}
      {reviewNudge ? (
        <ReviewNudgeStrip
          key={`${reviewNudge.dateISO}:${reviewNudge.weekStart}`}
          nudge={reviewNudge}
          onReview={handleReviewStart}
          onNotThisWeek={handleReviewNotThisWeek}
        />
      ) : shownNudge ? (
        <DriftNudgeStrip
          key={`${shownNudge.dateISO}:${shownNudge.krId}`}
          nudge={shownNudge}
          busy={driftBusy}
          onFormOpenChange={open => {
            setLockedNudge(open ? shownNudge : null);
            if (!open && !driftNudge) {
              // Only the lock kept the strip on screen: it unmounts now, so focus
              // needs a stable target rather than the page body.
              pendingFocusRef.current = 'any';
              requestAnimationFrame(tryPendingFocus);
            }
          }}
          onShowHabit={handleDriftShowHabit}
          onAddToToday={handleDriftAddToToday}
          onMoveToCycle={handleDriftMoveToCycle}
          onAddStarterTask={handleDriftStarterTask}
          onNotToday={handleDriftNotToday}
        />
      ) : null}

      {/* RFC 0003: this week's One change, a quiet line under the slot. */}
      {oneChange && <OneChangeLine text={oneChange} onHide={handleHideOneChange} />}

      {/* Empty State fallback when no tasks exist */}
      {displayed.length === 0 ? (
        <div className="today-empty-wrap">
          <EmptyState
            icon={<ClipboardList size={40} />}
            title="No tasks in your daily plan"
            message="Add tasks with priorities to generate your daily focus picks."
            actions={[{ label: 'Go to Tasks', onClick: onGoToTasks, primary: true }]}
          />
        </div>
      ) : (
        <>
          <section className="today-body">
            {/* NOW Card (#1 Task) */}
            {nowTask && (
              <NowCard
                task={nowTask}
                kr={nowKr}
                objective={nowObj}
                maxShare={maxShare}
                onStart={() => handleStart(nowTask.id)}
                onSkip={() => handleSkip(nowTask.id)}
              />
            )}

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
                    const streak = computeHabitStreaks(habit.ticks);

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
                <div className="today-panel-empty">
                  No active objectives in current cycle.
                </div>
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
        </>
      )}
    </div>
  );
}
