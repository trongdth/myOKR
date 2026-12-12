import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Check, ClipboardList, Plus, ChevronRight } from 'lucide-react';

const RING_RADIUS = 46;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const WEEKDAY_INITIALS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
import {
  getLocalDateString,
  computeFocusStreak,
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
  getCompletedPomodorosToday,
  type ScoredTask,
} from '../lib/today-focus';
import {
  clampPct,
  computeCyclePaceSnapshot,
  PACE_STATUS_CLASS,
  PACE_STATUS_LABEL,
} from '../lib/pace';
import { loadPaceInputs } from '../lib/pace-inputs';
import {
  clearPendingObjectiveFocus,
  navigateToSection,
  requestObjectiveFocus,
} from '../lib/navigation';
import { useSession } from './session/SessionProvider';
import NowCard from './today/NowCard';
import UpNextCard from './today/UpNextCard';
import LoadingState from './shared/LoadingState';
import { EmptyState } from './shared/EmptyState';
import '../styles/today.css';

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
  } = useSession();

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
  const [isLoading, setIsLoading] = useState(true);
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
        taskIds: newDisplayed.map(t => t.id),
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
      if (plan) saveTodayPlan({ ...plan, taskIds: newDisplayed.map(t => t.id) });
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
    navigateToSection('review');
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
                        className={`today-habit-item ${!isTicked ? 'active-pending' : ''}`}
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

              <div className="today-review-callout" onClick={handleNavigateToReview}>
                <span>Weekly review due Sunday</span>
                <ChevronRight size={13} />
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
