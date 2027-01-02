import {
  createContext, useContext, useState, useEffect, useRef, useCallback, useMemo, type ReactNode,
} from 'react';
import {
  loadSettings, saveSettings, loadTasks, saveTasks, loadHistory, saveHistory,
  loadTimerState, saveTimerState, clearTimerState,
  playCompletionSound, sendNotification,
  requestNotificationPermission, DEFAULT_SETTINGS, completePomodoroForTask, recordSessionInHistory,
  stampUpdatedAt, resolveSessionEndedAt, appendTask, applyTasksDiffInPlace,
  type PomodoroSettings, type SessionType, type PomodoroTask, type DailyRecord,
} from '../../lib/pomodoro-storage';
import { startAmbient, stopAmbient } from '../../lib/focus-music';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import ConfirmModal from '../ConfirmModal';

// Tauri injects __TAURI_INTERNALS__ at runtime; no type definitions exist for it.
const IS_TAURI = typeof window !== 'undefined' && (window as any).__TAURI_INTERNALS__ !== undefined;

// Structural equality for the background-sync refresh path. Sync runs every
// ~5 min, so the cost is negligible — and it lets us skip setState (and the
// resulting re-render) when a merge produced no actual data change.
const jsonEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Minutes for a session phase — the single focus/short/long lookup (PR #37 review #9). */
function durationMinutes(s: PomodoroSettings, type: SessionType): number {
  const minutes: Record<SessionType, number> = {
    focus: s.focusDuration,
    shortBreak: s.shortBreakDuration,
    longBreak: s.longBreakDuration,
  };
  return minutes[type];
}

// The Rust `get_timer_state` snapshot: remaining seconds, whether the backend
// timer is running, and its session type — the authoritative word on what the
// backend timer is doing, polled whenever the frontend's view is in doubt.
type TimerSnapshot = [number, boolean, string];

/** Whether the phase AFTER `type` auto-starts when `type` completes (see
 * docs/design-system.md, "Session posture" — both transitions auto-start by
 * default since the 2026-09-26 revision; the toggles keep the OFF variants). */
function autoStartsNextPhase(s: PomodoroSettings, type: SessionType): boolean {
  return type === 'focus' ? s.autoStartBreaks : s.autoStartFocus;
}

// A completion delivered more than this long after the timer's estimated end
// is a missed event being processed late (suspended webview / listener gap),
// not normal delivery jitter (~1s) — the session must be recorded with its
// true end, not `now` (see resolveSessionEndedAt).
const LATE_COMPLETION_THRESHOLD_MS = 30_000;

// How long past the timer's true end the watchdog tolerates silence before
// reconciling against the backend. Rust ticks arrive every ~1s, so 3s without
// one means the event stream is broken — but the margin stays clear of
// delivery jitter, and a spurious reconcile is one cheap snapshot read.
const MISSED_COMPLETION_GRACE_MS = 3_000;

export interface SessionContextValue {
  // data
  settings: PomodoroSettings;
  tasks: PomodoroTask[];
  history: DailyRecord[];
  // timer runtime
  sessionType: SessionType;
  timeLeft: number;
  isRunning: boolean;
  completedPomos: number;
  activeTaskId: string | null;
  activeTask: PomodoroTask | null;
  activeFocusTaskId: string | null; // decision A — task currently being focused
  /** When the current session was started (null until started; cleared on reset or completion). */
  sessionStartedAt: string | null;
  isLoading: boolean;
  pulse: boolean;
  // derived display
  totalSeconds: number;
  progress: number;
  minutes: number;
  seconds: number;
  // controls
  toggleTimer: () => void;
  startTimer: () => void;
  resetTimer: () => void;
  switchSession: (type: SessionType) => void;
  setActiveTask: (id: string | null) => void; // guarded (confirms on switch while running)
  updateSetting: <K extends keyof PomodoroSettings>(key: K, value: PomodoroSettings[K]) => void;
  resetSettings: () => void;
  handleTasksChange: (tasks: PomodoroTask[]) => void;
  /** Append one task in place (rule 11); resolves once it is stored and in session state. */
  addTask: (task: PomodoroTask) => Promise<void>;
  clearSessionData: () => Promise<void>; // history clear + timer reset (Analytics clear)
  importSessionData: (data: { settings: PomodoroSettings; tasks: PomodoroTask[]; history: DailyRecord[] }) => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  // ----- State -----
  const [settings, setSettings] = useState<PomodoroSettings>(DEFAULT_SETTINGS);
  const [sessionType, setSessionType] = useState<SessionType>('focus');
  const [timeLeft, setTimeLeft] = useState(25 * 60);
  const [isRunning, setIsRunning] = useState(false);
  const [completedPomos, setCompletedPomos] = useState(0);
  const [tasks, setTasks] = useState<PomodoroTask[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [history, setHistory] = useState<DailyRecord[]>([]);
  const [pulse, setPulse] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isConfirmNoTaskOpen, setIsConfirmNoTaskOpen] = useState(false);
  const [isConfirmSwitchTaskOpen, setIsConfirmSwitchTaskOpen] = useState(false);
  const [isConfirmTaskChangedOpen, setIsConfirmTaskChangedOpen] = useState(false);

  const sessionStartRef = useRef<string | null>(null);
  const autoStartTimeoutRef = useRef<number | null>(null);
  const lastFocusTaskId = useRef<string | null>(null);
  const pendingAutoStart = useRef<(() => void) | null>(null);
  const pendingSwitchTaskId = useRef<string | null>(null);
  // The true end of the current Rust timer: set when a timer starts (now +
  // remaining seconds), refined by every tick. Survives a pause (the Rust
  // end_timestamp is frozen across it) and is cleared when the session
  // completes or is reset — so a completion processed late (missed event) can
  // still record the honest end instead of inflating the session by the gap.
  const completionAtRef = useRef<number | null>(null);
  // Guards against a session completion being handled more than once. Completion
  // can be signalled from up to three places (timer-complete event, window-focus
  // sync, and the timeLeft===0 effect); without this, a double signal would
  // double-count pomodoros, history records, and notifications.
  const completionHandledRef = useRef(false);
  // Discards stale `get_timer_state` responses: a poll issued for one session
  // must not act after a completion or a session transition has superseded it.
  // The response only reflects the world when Rust processed the command, but
  // its .then runs whenever the webview gets to it — which can be seconds
  // later if the JS thread was blocked (an Automerge write at a completion).
  // Acting on such a response completed brand-new sessions: a phantom pomodoro
  // and a full-duration history record. Bumped on every completion and on
  // every isRunning transition; reconcileWithBackend captures the value when
  // the poll is issued and drops the response on mismatch.
  const timerEpochRef = useRef(0);
  // resetTimer is recreated each render (it closes over the current
  // totalSeconds). clearSessionData is memoized with [], so it must read the
  // latest resetTimer through this ref — otherwise it captures the first
  // render's resetTimer and resets the timer to the default 25-min focus even
  // after the user has customized the duration.
  const resetTimerRef = useRef<() => void>(() => {});

  // ----- Load on mount -----
  useEffect(() => {
    async function init() {
      const s = await loadSettings();
      setSettings(s);

      // Restore timer state
      const saved = await loadTimerState();

      let timerStateSynced = false;
      if (IS_TAURI) {
        try {
          const res = await invoke<TimerSnapshot>('get_timer_state');
          if (res) {
            const [secs, running, type] = res;
            if (running) {
              setTimeLeft(secs);
              setIsRunning(true);
              setSessionType(type as SessionType);
              timerStateSynced = true;
              if (saved) {
                setActiveTaskId(saved.activeTaskId);
                setCompletedPomos(saved.completedPomos);
                sessionStartRef.current = saved.sessionStartedAt;
              }
            }
          }
        } catch (e) {
          console.error('Failed to sync initial timer state from Rust', e);
        }
      }

      if (!timerStateSynced && saved) {
        setSessionType(saved.sessionType);
        setActiveTaskId(saved.activeTaskId);
        setCompletedPomos(saved.completedPomos);
        sessionStartRef.current = saved.sessionStartedAt;

        if (saved.isRunning && saved.sessionStartedAt) {
          const now = new Date().getTime();
          const lastUpdated = new Date(saved.lastUpdated).getTime();
          const elapsedSeconds = Math.floor((now - lastUpdated) / 1000);
          const newTimeLeft = Math.max(0, saved.timeLeft - elapsedSeconds);
          // The saved timer's true end: last save + its remaining seconds. If
          // the session already finished while the app was gone (newTimeLeft
          // 0), the restore-time completion records THIS end — otherwise a
          // break that ended hours ago inflates to a hours-long record
          // (Rust's in-memory timer is lost on quit; this snapshot is the
          // only witness of when the session really ended).
          const savedEndMs = lastUpdated + saved.timeLeft * 1000;
          if (Number.isFinite(savedEndMs)) completionAtRef.current = savedEndMs;
          setTimeLeft(newTimeLeft);
          setIsRunning(true);
        } else {
          setTimeLeft(saved.timeLeft);
          setIsRunning(false);
        }
      } else if (!timerStateSynced) {
        setTimeLeft(s.focusDuration * 60);
      }

      setTasks(await loadTasks());
      setHistory(await loadHistory());

      requestNotificationPermission();
      setIsLoading(false);
    }
    init();
  }, []);

  // Keep sessionTypeRef in sync so background sync callbacks don't capture stale state
  const sessionTypeRef = useRef(sessionType);
  useEffect(() => {
    sessionTypeRef.current = sessionType;
  }, [sessionType]);

  const timeLeftRef = useRef(timeLeft);
  useEffect(() => {
    timeLeftRef.current = timeLeft;
  }, [timeLeft]);

  // Read by reconcileWithBackend (below), which runs from event listeners and
  // intervals that must not re-register whenever isRunning flips.
  const isRunningRef = useRef(isRunning);
  useEffect(() => {
    isRunningRef.current = isRunning;
  }, [isRunning]);

  // Keep tasksRef in sync so handleTasksChange (a stable useCallback) can diff
  // incoming tasks against the latest without a stale closure. Powers the
  // updatedAt stamp on the Task-detail footer's "updated X ago" readout.
  const tasksRef = useRef(tasks);
  useEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);

  const activeTaskIdRef = useRef(activeTaskId);
  useEffect(() => {
    activeTaskIdRef.current = activeTaskId;
  }, [activeTaskId]);

  const refreshSeqRef = useRef(0);

  // Listen to background sync and reload the session data dynamically.
  useEffect(() => {
    async function refreshData() {
      const seq = ++refreshSeqRef.current;
      const [s, loadedTasks, loadedHistory] = await Promise.all([
        loadSettings(),
        loadTasks(),
        loadHistory(),
      ]);
      if (seq !== refreshSeqRef.current) return;

      setSettings(prev => (jsonEqual(prev, s) ? prev : s));

      if (!isRunning) {
        const curType = sessionTypeRef.current;
        const dur = durationMinutes(s, curType);
        const oldDur = durationMinutes(settings, curType);
        if (timeLeftRef.current === oldDur * 60) {
          setTimeLeft(dur * 60);
        }
      }

      setTasks(prev => (jsonEqual(prev, loadedTasks) ? prev : loadedTasks));
      const curActiveId = activeTaskIdRef.current;
      if (curActiveId && !loadedTasks.some(t => t.id === curActiveId && !t.isCompleted)) {
        setActiveTaskId(null);
        if (isRunningRef.current && sessionTypeRef.current === 'focus') {
          setIsRunning(false);
          sessionStartRef.current = null;
          completionAtRef.current = null;
          if (IS_TAURI) invoke('pause_timer').catch(console.error);
        }
      }
      setHistory(prev => (jsonEqual(prev, loadedHistory) ? prev : loadedHistory));
    }

    const handleSync = () => { void refreshData(); };
    window.addEventListener('myokr-data-synced', handleSync);
    return () => window.removeEventListener('myokr-data-synced', handleSync);
  }, [isRunning, settings.focusDuration, settings.shortBreakDuration, settings.longBreakDuration]);

  // ----- Persist timer state to localStorage -----
  useEffect(() => {
    if (isLoading) return;
    saveTimerState({
      sessionType,
      timeLeft,
      isRunning,
      lastUpdated: new Date().toISOString(),
      activeTaskId,
      completedPomos,
      sessionStartedAt: sessionStartRef.current,
    });
    // Intentionally omitting timeLeft to avoid writing to disk every second.
    // Timer recovery correctly uses lastUpdated to deduce elapsed time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionType, isRunning, activeTaskId, completedPomos, isLoading, sessionStartRef.current]);

  // ----- Derived values -----
  const activeTask = useMemo(
    () => (activeTaskId ? tasks.find(t => t.id === activeTaskId && !t.isCompleted) ?? null : null),
    [activeTaskId, tasks],
  );

  // Decision A — the task currently being focused (running). Drives the "pomo N
  // of M" position display so the count reflects the pomo you're ON, not finished.
  const activeFocusTaskId = isRunning && sessionType === 'focus' ? activeTaskId : null;

  const totalSeconds = durationMinutes(settings, sessionType) * 60;

  const progress = totalSeconds > 0 ? (totalSeconds - timeLeft) / totalSeconds : 0;
  const minutes = Math.floor(timeLeft / 60);
  const seconds = timeLeft % 60;

  // Start (or resume) a run. The completion guard is re-armed HERE — in the
  // same callback that sets isRunning true — and not only by the isRunning
  // effect below: when a completion's stop and the next phase's start coalesce
  // into one React commit (the completion's own Automerge writes block the JS
  // thread past the 500ms auto-start, so React renders the accumulated state
  // once), the intermediate `false` frame never renders, the effect never
  // re-runs, and the guard set by that completion stays armed for the whole
  // next session — swallowing its completion: no record, no next phase, no
  // auto-start (the 2026-10-12 "long break ends, nothing continues" report).
  const beginRun = useCallback(() => {
    completionHandledRef.current = false;
    setIsRunning(true);
  }, []);

  // ----- Handle timer reaching zero -----
  const handleSessionComplete = useCallback(() => {
    // Idempotency guard: only the first completion signal per session is honored.
    // The guard is reset when a new session starts (see beginRun / the
    // isRunning effect below).
    if (completionHandledRef.current) return;
    completionHandledRef.current = true;
    timerEpochRef.current++;

    setIsRunning(false);
    playCompletionSound();
    setPulse(true);
    setTimeout(() => setPulse(false), 2000);

    const nowMs = Date.now();
    // A completion processed long after the timer actually ended (missed
    // timer-complete event, suspended webview) must record the session's true
    // end — otherwise the gap inflates the record (observed: hours-long
    // "focuses"). On-time completions use `now` unchanged.
    const endedAt = resolveSessionEndedAt(completionAtRef.current, nowMs, LATE_COMPLETION_THRESHOLD_MS);
    completionAtRef.current = null;
    const now = new Date(nowMs).toISOString();
    const session = {
      startedAt: sessionStartRef.current || now,
      endedAt,
      type: sessionType,
      taskId: activeTaskId || undefined,
      completed: true,
    };
    sessionStartRef.current = null;

    if (sessionType === 'focus') {
      const newCompleted = completedPomos + 1;
      setCompletedPomos(newCompleted);

      lastFocusTaskId.current = activeTaskId;

      // Update active task IN-PLACE in the Automerge doc (rule 11: never overwrite
      // d.tasks with React state — that wiped tasks created mid-session once).
      if (activeTaskId) {
        const completedTaskId = activeTaskId;
        completePomodoroForTask(completedTaskId, now)
          .then(updatedTasks => {
            setTasks(updatedTasks);
            const completedTask = updatedTasks.find(t => t.id === completedTaskId);
            if (completedTask?.isCompleted) {
              setActiveTaskId(prev => (prev === completedTaskId ? null : prev));
            }
          })
          .catch(err => {
            console.error('Failed to complete pomodoro for task:', err);
          });
      }

      sendNotification('Pomodoro Complete!', 'Great work! Time for a break.');

      // Auto-transition to break
      const isLongBreak = newCompleted % settings.pomosBeforeLongBreak === 0;
      const nextType: SessionType = isLongBreak ? 'longBreak' : 'shortBreak';
      setSessionType(nextType);
      setTimeLeft(isLongBreak ? settings.longBreakDuration * 60 : settings.shortBreakDuration * 60);
      if (settings.autoStartBreaks) {
        if (autoStartTimeoutRef.current) clearTimeout(autoStartTimeoutRef.current);
        autoStartTimeoutRef.current = window.setTimeout(() => { autoStartTimeoutRef.current = null; beginRun(); }, 500);
      }

      // Record the focus session in-place (rule 11) — no load-modify-save race.
      recordSessionInHistory(session, settings.focusDuration)
        .then(setHistory)
        .catch(console.error);
    } else {
      // Break completed
      sendNotification('Break Over!', 'Ready to focus again?');

      // Auto-transition to focus
      setSessionType('focus');
      setTimeLeft(settings.focusDuration * 60);
      if (settings.autoStartFocus) {
        const prevId = lastFocusTaskId.current;
        const prevTask = prevId ? tasks.find(t => t.id === prevId) : null;

        if (activeTaskId && prevId && activeTaskId !== prevId && prevTask && !prevTask.isCompleted) {
          pendingAutoStart.current = () => {
            if (!sessionStartRef.current) sessionStartRef.current = new Date().toISOString();
            beginRun();
          };
          setIsConfirmTaskChangedOpen(true);
        } else if (!activeTask) {
          setIsConfirmNoTaskOpen(true);
        } else {
          if (autoStartTimeoutRef.current) clearTimeout(autoStartTimeoutRef.current);
          autoStartTimeoutRef.current = window.setTimeout(() => { autoStartTimeoutRef.current = null; beginRun(); }, 500);
        }
      }

      // Record the break session in-place (rule 11).
      recordSessionInHistory(session, 0)
        .then(setHistory)
        .catch(console.error);
    }
  }, [sessionType, completedPomos, activeTaskId, activeTask, tasks, settings, beginRun]);

  // Keep a ref to the latest handleSessionComplete so the Tauri event
  // listeners (registered once per app lifetime, below) always call the
  // current handler: the callback's identity changes whenever
  // `tasks`/`sessionType` do, and a mount-only registration can't see those
  // updates — without this ref it would fire a stale completion handler
  // (e.g. one that double-completes and skips the break).
  const handleSessionCompleteRef = useRef(handleSessionComplete);
  useEffect(() => {
    handleSessionCompleteRef.current = handleSessionComplete;
  }, [handleSessionComplete]);

  // Reconcile the frontend's view of the timer with the backend's snapshot —
  // the single recovery path for a completion whose event was lost (dropped
  // IPC / suspended webview). Called by the window-focus and visibilitychange
  // listeners and by the running-session watchdog below; it reads live state
  // through refs only, so every caller gets the same behavior no matter when
  // it was registered.
  const reconcileWithBackend = useCallback(() => {
    const epoch = timerEpochRef.current;
    invoke<TimerSnapshot>('get_timer_state').then((res) => {
      // The session changed while this poll was in flight (completed, paused,
      // restarted): the response describes a timer that no longer exists.
      if (epoch !== timerEpochRef.current) return;
      if (!res) return;
      const [secs, running, type] = res;

      // A backend timer reporting 0 seconds left is DONE — whether or not Rust's
      // loop has already marked it stopped, and whether or not the frontend
      // still believes a session is running. The old check required
      // `isRunningRef.current`, so a session left parked at its final second
      // (a late completion processed while the frontend had stopped — the
      // 2026-10-12 long-break report, which sat paused at 00:00 for 49
      // minutes) was never closed out: no record, no next phase, no auto-start.
      // Close the session out exactly like the delivered event would; the
      // completion guard absorbs a late duplicate.
      if (secs === 0 && (isRunningRef.current || timeLeftRef.current <= 1)) {
        setTimeLeft(0);
        handleSessionCompleteRef.current();
      } else if (running) {
        // Backend is running: re-sync the display (and the true-end estimate)
        // from the authoritative snapshot; the next tick re-refines it.
        completionAtRef.current = Date.now() + secs * 1000;
        setTimeLeft(secs);
        setIsRunning(true);
        setSessionType(type as SessionType);
      } else {
        // Backend not running with time left (paused out-of-band, or a start
        // that never took): match it instead of running on stale ticks.
        setIsRunning(false);
      }
    }).catch(console.error);
  }, []);

  // ----- Timer tick (browser fallback — plain tab, no Tauri runtime) -----
  useEffect(() => {
    if (IS_TAURI) return;
    if (!isRunning) return;
    if (!sessionStartRef.current) sessionStartRef.current = new Date().toISOString();
    completionAtRef.current = Date.now() + timeLeftRef.current * 1000;

    const id = window.setInterval(() => {
      setTimeLeft(prev => {
        if (prev <= 1) {
          clearInterval(id);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(id);
  }, [isRunning]);

  // ----- Tauri Rust backend events -----
  // Registered ONCE per app lifetime: both handlers read the latest state
  // through refs (handleSessionCompleteRef; the tick handler touches refs and
  // setState only), so there is nothing to re-bind when isRunning flips — and
  // re-registering would only open async teardown gaps a one-shot
  // `timer-complete` can fall into (the dropped event that freezes the clock
  // at 00:01). `cancelled` still guards unmount racing the async registration.
  useEffect(() => {
    if (!IS_TAURI) return;

    let cancelled = false;
    let unlistenTick: (() => void) | null = null;
    let unlistenComplete: (() => void) | null = null;

    listen<number>('timer-tick', (event) => {
      // The timer's true end: this tick's arrival time plus its remaining
      // seconds. Refined every second; survives a pause; used as the honest
      // endedAt when the completion event is processed late.
      completionAtRef.current = Date.now() + event.payload * 1000;
      setTimeLeft(event.payload);
    }).then(fn => {
      if (cancelled) fn();
      else unlistenTick = fn;
    }).catch(console.error);

    listen('timer-complete', () => {
      handleSessionCompleteRef.current();
    }).then(fn => {
      if (cancelled) fn();
      else unlistenComplete = fn;
    }).catch(console.error);

    return () => {
      cancelled = true;
      if (unlistenTick) unlistenTick();
      if (unlistenComplete) unlistenComplete();
    };
  }, []);

  // Sync state on window focus and on webview visibility. Both run the same
  // reconcile: the webview can be suspended (screen lock, app nap) and resume
  // WITHOUT a focus event — the OS suspends it underneath a window that never
  // lost OS focus — so a missed completion must heal on visibilitychange too.
  // The callback is stable and reads state via refs, so these listeners also
  // register once per app lifetime.
  useEffect(() => {
    if (!IS_TAURI) return;
    window.addEventListener('focus', reconcileWithBackend);
    document.addEventListener('visibilitychange', reconcileWithBackend);
    return () => {
      window.removeEventListener('focus', reconcileWithBackend);
      document.removeEventListener('visibilitychange', reconcileWithBackend);
    };
  }, [reconcileWithBackend]);

  // Watchdog for a completion whose event was lost (dropped IPC / suspended
  // webview): the clock freezes at 00:01 — timeLeft is 1, so the
  // timeLeft===0 effect never fires, and the focus/visibility listeners above
  // need user-driven events. While a session runs, ticks refine
  // completionAtRef every second; once the true end passes with no tick and
  // no completion, reconcile against the backend. A healthy timer never
  // reaches the poll: the grace is past tick-cadence jitter, and every tick
  // pushes the threshold a second out.
  //
  // The interval also watches a session PARKED at its final second while
  // paused — the state a late completion can leave behind (the frontend
  // stopped, the clock at 00:00/00:01, nothing left to signal it). It must
  // close out with no interaction at all: reconcile at once (no grace — there
  // are no ticks to wait out). The completion advances the phase and clears
  // sessionStartRef, so the condition clears itself.
  useEffect(() => {
    if (!IS_TAURI || isLoading) return;
    const id = window.setInterval(() => {
      if (!isRunning) {
        if (timeLeftRef.current <= 1 && sessionStartRef.current) reconcileWithBackend();
        return;
      }
      const endMs = completionAtRef.current;
      if (endMs === null || Date.now() <= endMs + MISSED_COMPLETION_GRACE_MS) return;
      reconcileWithBackend();
    }, 1000);
    return () => clearInterval(id);
  }, [isRunning, isLoading, reconcileWithBackend]);

  // Control Rust timer state
  useEffect(() => {
    if (!IS_TAURI || isLoading) return;

    if (isRunning) {
      // The timer froze at its final second because its completion event was
      // missed (suspended webview / listener gap). Restarting it now would run
      // a 1-second Rust timer whose record inherits the stale sessionStartRef —
      // inflating the focus by the whole gap. Close the session out first; the
      // auto-transition stages the next phase.
      if (timeLeftRef.current <= 1 && sessionStartRef.current) {
        handleSessionComplete();
        // The click that landed here was an explicit start: when the next
        // phase won't auto-start (its auto-start setting is off, or a confirm
        // modal isn't in play), staging alone eats the click — the timer sits
        // paused at the next phase and "Start" appears to do nothing (the
        // frozen-break report). Run the staged phase instead — except that a
        // taskless focus gets the same No-Task confirm the normal start path
        // enforces. The re-run of this effect reads the freshly staged
        // timeLeft (the ref-sync effect runs first), so it starts a full
        // next-phase timer on a fresh sessionStartRef.
        if (!autoStartsNextPhase(settings, sessionType)) {
          if (sessionType !== 'focus' && !activeTask) setIsConfirmNoTaskOpen(true);
          else beginRun();
        }
        return;
      }
      if (!sessionStartRef.current) sessionStartRef.current = new Date().toISOString();
      // Track the true end of this Rust timer (start + remaining seconds). Not
      // cleared on pause — the Rust end_timestamp is frozen across it, so the
      // estimate stays the honest end if the completion is processed late.
      completionAtRef.current = Date.now() + timeLeftRef.current * 1000;
      invoke('start_timer', { secs: timeLeftRef.current, sessionType }).catch(console.error);
    } else {
      invoke('pause_timer').catch(console.error);
    }
  }, [isRunning, sessionType, isLoading, handleSessionComplete]);

  // A timer reaching 0 is over — running, or parked at 0 while paused (a late
  // completion left the frontend stopped at its final second; the dead clock
  // must not survive as a state). The completion advances the phase and
  // re-arms/consumes the guard, so this cannot fire twice for one session.
  useEffect(() => {
    if (timeLeft === 0) handleSessionComplete();
  }, [timeLeft, isRunning, handleSessionComplete]);

  // A new session begins whenever isRunning goes true (manual start, auto-start
  // after a break, or the switch-task confirm flow) — clear the completion guard
  // so the next completion is honored. Every start path also re-arms the guard
  // synchronously (beginRun), which covers the coalesced commits this effect
  // cannot see; the clear here stays as the belt-and-braces for any future
  // start path. Any isRunning transition also bumps the timer epoch: in-flight
  // polls predate the start/pause the transition caused, so their responses are
  // stale by definition.
  useEffect(() => {
    if (isRunning) completionHandledRef.current = false;
    timerEpochRef.current++;
  }, [isRunning]);

  // ----- Ambient sound (ADR-0015) -----
  // Plays the selected ambient preset while a focus session is actively running.
  // Stops on pause, on session end/break, or when the preset is 'none'. The
  // preset can also be swapped mid-session; startAmbient is idempotent and
  // disposes the old engine when the preset changes.
  useEffect(() => {
    if (isRunning && sessionType === 'focus' && settings.ambientPreset !== 'none') {
      startAmbient(settings.ambientPreset);
    } else {
      stopAmbient();
    }
    return () => stopAmbient();
  }, [isRunning, sessionType, settings.ambientPreset]);

  // ----- Update window title + system tray -----
  useEffect(() => {
    const timerText = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    const sessionLabel = sessionType === 'focus' ? 'Focus' : 'Break';

    if (isRunning) {
      document.title = `${timerText} · ${sessionLabel}`;
    } else {
      document.title = 'myOKR';
      // Only update tray title when not running (Rust timer updates it natively when running)
      if (IS_TAURI) {
        invoke('update_tray_title', {
          title: timerText,
          tooltip: `Ready to ${sessionLabel} (${timerText})`
        }).catch(() => {});
      }
    }

    return () => {
      document.title = 'myOKR';
      if (IS_TAURI) invoke('reset_tray').catch(() => {});
    };
  }, [isRunning, minutes, seconds, sessionType]);

  // ----- Controls -----
  const toggleTimer = () => {
    if (!isRunning && sessionType === 'focus' && !activeTask) {
      setIsConfirmNoTaskOpen(true);
      return;
    }
    if (!isRunning && !sessionStartRef.current) sessionStartRef.current = new Date().toISOString();
    if (isRunning) setIsRunning(false);
    else beginRun();
  };

  const startTimer = () => {
    if (!sessionStartRef.current) sessionStartRef.current = new Date().toISOString();
    beginRun();
  };

  const resetTimer = () => {
    setIsRunning(false);
    sessionStartRef.current = null;
    completionAtRef.current = null;
    if (autoStartTimeoutRef.current) { clearTimeout(autoStartTimeoutRef.current); autoStartTimeoutRef.current = null; }
    setTimeLeft(totalSeconds);
    if (IS_TAURI) invoke('reset_timer_state').catch(console.error);
  };
  resetTimerRef.current = resetTimer;

  const switchSession = (type: SessionType) => {
    setIsRunning(false);
    sessionStartRef.current = null;
    completionAtRef.current = null;
    if (autoStartTimeoutRef.current) { clearTimeout(autoStartTimeoutRef.current); autoStartTimeoutRef.current = null; }
    setSessionType(type);
    const dur = durationMinutes(settings, type);
    setTimeLeft(dur * 60);
    if (IS_TAURI) invoke('reset_timer_state').catch(console.error);
  };

  const updateSetting = <K extends keyof PomodoroSettings>(key: K, value: PomodoroSettings[K]) => {
    const next = { ...settings, [key]: value };
    setSettings(next);
    saveSettings(next).catch(console.error); // rule 3: act first, persist non-blocking
    if (key === 'focusDuration' && sessionType === 'focus') setTimeLeft((value as number) * 60);
    if (key === 'shortBreakDuration' && sessionType === 'shortBreak') setTimeLeft((value as number) * 60);
    if (key === 'longBreakDuration' && sessionType === 'longBreak') setTimeLeft((value as number) * 60);
  };

  const resetSettings = useCallback(() => {
    const next: PomodoroSettings = { ...DEFAULT_SETTINGS };
    setSettings(next);
    saveSettings(next).catch(console.error); // rule 3: act first, persist non-blocking
    if (!isRunningRef.current && sessionStartRef.current === null) {
      setTimeLeft(durationMinutes(next, sessionTypeRef.current) * 60);
    }
  }, []);

  // useCallback so task views (React.memo) don't re-render on every 1-second
  // timer tick — these only reference stable setters / refs / scalar state.
  // Stamps `updatedAt` on any task whose object identity changed vs the last
  // persisted array (callers preserve refs for unchanged tasks via `.map`, so
  // reference inequality pinpoints the edited task — or a brand-new one). This
  // is the single funnel for all task writes, so every edit path — detail modal,
  // TaskList inline cells, task creation, pomodoro completion — gets stamped.
  const handleTasksChange = useCallback((incoming: PomodoroTask[]) => {
    const prev = tasksRef.current;
    const now = new Date().toISOString();
    const stamped = incoming.map(t => {
      const p = prev.find(x => x.id === t.id);
      return (!p || p !== t) ? stampUpdatedAt(t, now) : t;
    });
    tasksRef.current = stamped;
    setTasks(stamped);
    applyTasksDiffInPlace(prev, stamped).catch((err) => { // rule 3 + rule 11: act first, mutate in-place
      console.error(err);
      // Not saved: show what the doc holds.
      loadTasks().then((stored) => {
        tasksRef.current = stored;
        setTasks(stored);
      }).catch(console.error);
    });
  }, []);

  // Add one task IN PLACE (rule 11), not through handleTasksChange, which saves
  // the whole array. State updates only after the task is stored, so any Day
  // plan rebuild that sees it in `tasks` can also find it in the doc; the
  // functional merge keeps concurrent optimistic edits in state.
  const addTask = useCallback(async (task: PomodoroTask) => {
    const stamped = stampUpdatedAt(task, new Date().toISOString());
    await appendTask(stamped);
    setTasks(prev => (prev.some(t => t.id === stamped.id) ? prev : [...prev, stamped]));
  }, []);

  // Guarded active-task setter: switching task during a running focus confirms.
  const setActiveTask = useCallback((id: string | null) => {
    if (isRunning && sessionType === 'focus' && id !== activeTaskId && id !== null && activeTaskId !== null) {
      pendingSwitchTaskId.current = id;
      setIsRunning(false);
      setIsConfirmSwitchTaskOpen(true);
      return;
    }
    if (isRunning && sessionType === 'focus' && id === null) {
      setIsRunning(false);
    }
    setActiveTaskId(id);
  }, [isRunning, sessionType, activeTaskId]);

  // Analytics: clear history + reset timer
  const clearSessionData = useCallback(async () => {
    setHistory([]); saveHistory([]).catch(console.error);
    setCompletedPomos(0);
    await clearTimerState();
    resetTimerRef.current();
  }, []);

  // Analytics: import replaces settings/tasks/history and resets the timer
  const importSessionData = useCallback(async (data: { settings: PomodoroSettings; tasks: PomodoroTask[]; history: DailyRecord[] }) => {
    const s = data.settings;
    setSettings(s);
    saveSettings(s).catch(console.error);
    setTasks(data.tasks);
    saveTasks(data.tasks).catch(console.error);
    setHistory(data.history);
    saveHistory(data.history).catch(console.error);
    setCompletedPomos(0);
    setSessionType('focus');
    setTimeLeft(s.focusDuration * 60);
    setIsRunning(false);
    sessionStartRef.current = null;
    await clearTimerState();
  }, []);

  const value: SessionContextValue = {
    settings, tasks, history,
    sessionType, timeLeft, isRunning, completedPomos, activeTaskId, activeTask, activeFocusTaskId,
    sessionStartedAt: sessionStartRef.current,
    isLoading, pulse,
    totalSeconds, progress, minutes, seconds,
    toggleTimer, startTimer, resetTimer, switchSession,
    setActiveTask, updateSetting, resetSettings, handleTasksChange, addTask,
    clearSessionData, importSessionData,
  };

  return (
    <SessionContext.Provider value={value}>
      {children}
      {/* Session-coupled confirms — always mounted so they surface on any page. */}
      <ConfirmModal
        isOpen={isConfirmNoTaskOpen}
        onClose={() => setIsConfirmNoTaskOpen(false)}
        onConfirm={startTimer}
        title="No Task Selected"
        message="You haven't selected a task for this focus session. Start anyway?"
        confirmText="Start Anyway"
        danger={false}
      />
      <ConfirmModal
        isOpen={isConfirmSwitchTaskOpen}
        onClose={() => { setIsConfirmSwitchTaskOpen(false); pendingSwitchTaskId.current = null; startTimer(); }}
        onConfirm={() => { setActiveTaskId(pendingSwitchTaskId.current); pendingSwitchTaskId.current = null; startTimer(); }}
        title="Switch Task?"
        message="The timer is running. Do you want to switch to a different task?"
        confirmText="Switch"
        danger={false}
      />
      <ConfirmModal
        isOpen={isConfirmTaskChangedOpen}
        onClose={() => { setIsConfirmTaskChangedOpen(false); pendingAutoStart.current = null; }}
        onConfirm={() => {
          const fn = pendingAutoStart.current;
          pendingAutoStart.current = null;
          fn?.();
        }}
        title="Task Changed"
        message="The active task changed during your break. Continue with the new task?"
        confirmText="Continue"
        danger={false}
      />
    </SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used within a SessionProvider');
  return ctx;
}
