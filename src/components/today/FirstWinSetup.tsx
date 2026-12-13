import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Play } from 'lucide-react';
import { generateId } from '../../lib/pomodoro-storage';
import type { CompletionMode } from '../../lib/okr-storage';
import { preferredScrollBehavior } from '../../lib/a11y';
import { useKrDraft, normalizeKrDraft, KrDraftControls } from '../okr/KrDraftControls';

const TITLE_MAX = 200;

export interface FirstWinGoalInput {
  /** Chosen once per setup, so a double click or a retry finds its own write. */
  objectiveId: string;
  keyResultId: string;
  habitId?: string;
  objectiveTitle: string;
  krTitle: string;
  mode: CompletionMode;
  targetValue: number;
  /** Only a manual key result starts above 0; derived modes count from the data. */
  currentValue: number;
  /** Habit key results: the habit created with the goal. */
  habitName?: string;
}

export interface FirstWinGoalDone {
  krId: string;
  krTitle: string;
  mode: CompletionMode;
  habitId: string | null;
}

/** How the setup ended: skipped, a goal with no second step, or a first task saved. */
export type FirstWinClose = 'skip' | 'goal' | 'task';

interface FirstWinSetupProps {
  /** The month the goal is for, `January`: Day plan's "this month" can already be next month. */
  monthName: string;
  /** Skip when it opened by itself, Cancel when the user opened it. */
  dismissLabel: 'Skip' | 'Cancel';
  /** A focus session is running or paused: Start focus would credit it to the new task. */
  sessionActive: boolean;
  /** Writes the goal; null when it could not be saved. */
  onCreateGoal: (goal: FirstWinGoalInput) => Promise<FirstWinGoalDone | null>;
  /** Stores and queues the first task (first in the plan when `start`); false when it could not be saved. */
  onCreateTask: (task: { taskId: string; title: string; krId: string; start: boolean }) => Promise<boolean>;
  /** Start focus: called after the task is stored and the card has closed, unless the user left meanwhile. */
  onStartTask: (taskId: string) => void;
  /** The flow ended. `goal` is set once step 1 was saved; `saving` when the user left while a save was still running. */
  onClose: (how: FirstWinClose, goal: FirstWinGoalDone | null, opts?: { saving?: boolean }) => void;
  /** Said to assistive technology; `visible` also shows it on screen (a failure after the user left has no card to say it). */
  onAnnounce: (message: string, opts?: { visible?: boolean }) => void;
  /** The user typed in a field: a sync that brings goals in must not close the setup. */
  onTouched?: () => void;
}

/**
 * RFC 0004 First-Win setup: one goal that tracks itself, then one action now.
 * It lives in the NOW area of Day plan, writes each step when it finishes, and
 * every step skips in one click. Each step has one primary action (Next, Create
 * goal or Start focus), the designed exception to Day plan's one primary; Skip,
 * Cancel and Save for later are ghost buttons.
 */
export default function FirstWinSetup({
  monthName, dismissLabel, sessionActive, onCreateGoal, onCreateTask, onStartTask, onClose, onAnnounce, onTouched,
}: FirstWinSetupProps) {
  const headingId = useId();
  const rootRef = useRef<HTMLElement>(null);
  const objectiveRef = useRef<HTMLInputElement>(null);
  const krRef = useRef<HTMLInputElement>(null);
  const habitRef = useRef<HTMLInputElement>(null);
  const taskRef = useRef<HTMLInputElement>(null);
  const ids = useRef({ objective: generateId(), keyResult: generateId(), habit: generateId(), task: generateId() });
  // A ref guard as well as state: two clicks in one frame both see busy === false.
  const busyRef = useRef(false);
  // Set when the user dismisses the card (or it unmounts) while a save is in flight: that save
  // still lands, but it no longer moves the screen, opens Session or steals focus.
  const dismissedRef = useRef(false);
  useEffect(() => {
    dismissedRef.current = false;
    return () => { dismissedRef.current = true; };
  }, []);

  const [step, setStep] = useState<1 | 2>(1);
  const [objectiveTitle, setObjectiveTitle] = useState('');
  const [krTitle, setKrTitle] = useState('');
  const [habitName, setHabitName] = useState<string | null>(null); // null: follows the key result title
  const [taskTitle, setTaskTitle] = useState('');
  const [goal, setGoal] = useState<FirstWinGoalDone | null>(null);
  const [busy, setBusy] = useState(false);
  const errorId = useId();
  const [error, setError] = useState<string | null>(null);
  // A hint says which field it is about (aria-invalid, aria-describedby) and is a new element each time, so
  // pressing Enter twice in the same empty field says it twice instead of once.
  const [hintFor, setHintFor] = useState<'objective' | 'kr' | 'habit' | 'task' | null>(null);
  const [errorSeq, setErrorSeq] = useState(0);
  const clearError = () => {
    setError(null);
    setHintFor(null);
  };
  const raise = (message: string, field: 'objective' | 'kr' | 'habit' | 'task' | null = null) => {
    setError(message);
    setHintFor(field);
    setErrorSeq(n => n + 1);
  };
  const draft = useKrDraft('focus_pomodoros');

  const isHabit = draft.mode === 'habit';
  const twoSteps = draft.mode !== 'habit' && draft.mode !== 'manual';
  const habitValue = habitName ?? krTitle;
  const valid = objectiveTitle.trim() !== '' && krTitle.trim() !== '' && (!isHabit || habitValue.trim() !== '');

  // Picking another type can remove the field a hint is about: it goes with it.
  useEffect(() => {
    clearError();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the mode changing matters
  }, [draft.mode]);

  // Opening brings it into view (a no-op where it already is) and focuses its first field.
  useEffect(() => {
    rootRef.current?.scrollIntoView({ block: 'nearest', behavior: preferredScrollBehavior() });
    objectiveRef.current?.focus();
  }, []);

  // The first-launch tour is a modal: when it closes, focus would fall to the
  // page body, so it comes here instead.
  useEffect(() => {
    const onTourClosed = () => {
      if (step === 1) objectiveRef.current?.focus();
    };
    window.addEventListener('myokr-walkthrough-closed', onTourClosed);
    return () => window.removeEventListener('myokr-walkthrough-closed', onTourClosed);
  }, [step]);

  useEffect(() => {
    if (step === 2) taskRef.current?.focus();
  }, [step]);

  // Rule 3: leaving never waits on a save, so Skip and Cancel stay available while one runs.
  const dismiss = (done: FirstWinGoalDone | null) => {
    const saving = busyRef.current;
    dismissedRef.current = true;
    onClose('skip', done, { saving });
  };

  const submitGoal = async (e: FormEvent) => {
    e.preventDefault();
    if (busyRef.current) return;
    // A primary that is not ready is aria-disabled, not disabled, so it stays reachable: pressing it, or
    // Enter in a field, says what is missing and goes there. A disabled button would say nothing.
    if (!valid) {
      if (objectiveTitle.trim() === '') {
        raise('Name the objective to continue.', 'objective');
        objectiveRef.current?.focus();
      } else if (krTitle.trim() === '') {
        raise('Name the key result to continue.', 'kr');
        krRef.current?.focus();
      } else {
        raise('Name the habit to continue.', 'habit');
        habitRef.current?.focus();
      }
      return;
    }
    busyRef.current = true;
    setBusy(true);
    clearError();
    let done: FirstWinGoalDone | null = null;
    try {
      done = await onCreateGoal({
        objectiveId: ids.current.objective,
        keyResultId: ids.current.keyResult,
        habitId: isHabit ? ids.current.habit : undefined,
        objectiveTitle: objectiveTitle.trim(),
        krTitle: krTitle.trim(),
        mode: draft.mode,
        ...normalizeKrDraft(draft),
        habitName: isHabit ? habitValue.trim() : undefined,
      });
    } catch (err) {
      console.error('Failed to save the first goal:', err);
    }
    busyRef.current = false;
    setBusy(false);
    if (dismissedRef.current) {
      // The user left while it saved: the goal lands and the screen stays put, but a failure must not be
      // silent after "still being saved".
      if (!done) onAnnounce("Couldn't save your goal. Use Set a goal to try again.", { visible: true });
      return;
    }
    if (!done) {
      raise("Couldn't save the goal. Try again.");
      return;
    }
    setGoal(done);
    if (!twoSteps) {
      onClose('goal', done);
      return;
    }
    setStep(2);
    onAnnounce(`Goal saved. Step 2 of 2: add one first step for ${done.krTitle}.`);
  };

  const submitTask = async (start: boolean) => {
    if (!goal || busyRef.current) return;
    const title = taskTitle.trim();
    if (!title) {
      raise('Type one first step to continue.', 'task');
      taskRef.current?.focus();
      return;
    }
    busyRef.current = true;
    setBusy(true);
    clearError();
    let ok = false;
    try {
      ok = await onCreateTask({ taskId: ids.current.task, title, krId: goal.krId, start });
    } catch (err) {
      console.error('Failed to save the first task:', err);
    }
    busyRef.current = false;
    setBusy(false);
    if (dismissedRef.current) {
      if (!ok) onAnnounce("Couldn't save your first step. Add it from the plan.", { visible: true });
      return;
    }
    if (!ok) {
      raise("Couldn't save the task. Try again.");
      return;
    }
    onClose('task', goal);
    if (start) onStartTask(ids.current.task);
  };

  return (
    <section
      ref={rootRef}
      className="first-win"
      aria-labelledby={headingId}
      // Escape leaves, like the other inline forms (ADR-0011). A Select or popover that is open takes it first,
      // and so does an input method: Escape while composing (Telex, VNI, kana) only cancels the composition
      // (Chromium marks it isComposing; WebKit fires it after compositionend with keyCode 229).
      onKeyDown={e => {
        if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
          e.preventDefault();
          dismiss(goal);
        }
      }}
    >
      <h2 id={headingId} className="first-win-title">Start {monthName} with one measurable goal</h2>

      {step === 1 ? (
        <form className="first-win-form" onSubmit={submitGoal} aria-busy={busy}>
          <p className="first-win-step">{twoSteps ? 'Step 1 of 2: Objective & key result' : 'Objective & key result'}</p>

          <label className="first-win-field">
            <span className="first-win-label">Objective</span>
            <input
              ref={objectiveRef}
              type="text"
              aria-invalid={hintFor === 'objective' || undefined}
              aria-describedby={hintFor === 'objective' ? errorId : undefined}
              className="drift-nudge-input"
              placeholder="e.g. Ship the v2 retention loop"
              value={objectiveTitle}
              maxLength={TITLE_MAX}
              onChange={e => { onTouched?.(); clearError(); setObjectiveTitle(e.target.value); }}
            />
          </label>
          <label className="first-win-field">
            <span className="first-win-label">Key result</span>
            <input
              ref={krRef}
              type="text"
              aria-invalid={hintFor === 'kr' || undefined}
              aria-describedby={hintFor === 'kr' ? errorId : undefined}
              className="drift-nudge-input"
              placeholder="e.g. Finish 20 focus pomodoros"
              value={krTitle}
              maxLength={TITLE_MAX}
              onChange={e => { onTouched?.(); clearError(); setKrTitle(e.target.value); }}
            />
          </label>
          <div className="first-win-field" role="group" aria-label="Track by">
            <span className="first-win-label" aria-hidden="true">Track by</span>
            <div className="first-win-track"><KrDraftControls draft={draft} /></div>
          </div>
          {isHabit && (
            <label className="first-win-field">
              <span className="first-win-label">New habit</span>
              <input
                ref={habitRef}
                type="text"
                aria-invalid={hintFor === 'habit' || undefined}
                aria-describedby={hintFor === 'habit' ? errorId : undefined}
                className="drift-nudge-input"
                value={habitValue}
                maxLength={TITLE_MAX}
                onChange={e => { onTouched?.(); clearError(); setHabitName(e.target.value); }}
              />
            </label>
          )}

          {error && <p id={errorId} key={errorSeq} className="first-win-error" role="alert">{error}</p>}
          <div className="first-win-actions">
            <button type="submit" className="btn first-win-primary" aria-disabled={!valid || busy}>
              {twoSteps ? 'Next: add first action' : 'Create goal'}
            </button>
            <button type="button" className="drift-nudge-btn" onClick={() => dismiss(null)}>
              {dismissLabel}
            </button>
          </div>
        </form>
      ) : (
        <form
          className="first-win-form"
          aria-busy={busy}
          onSubmit={e => {
            e.preventDefault();
            submitTask(!sessionActive);
          }}
        >
          <p className="first-win-step">Step 2 of 2: One first step for {goal?.krTitle}</p>
          <label className="first-win-field">
            <span className="first-win-label">Task</span>
            <input
              ref={taskRef}
              type="text"
              aria-invalid={hintFor === 'task' || undefined}
              aria-describedby={hintFor === 'task' ? errorId : undefined}
              className="drift-nudge-input"
              placeholder="e.g. Draft the first section"
              value={taskTitle}
              maxLength={TITLE_MAX}
              onChange={e => { onTouched?.(); clearError(); setTaskTitle(e.target.value); }}
            />
          </label>
          {error && <p id={errorId} key={errorSeq} className="first-win-error" role="alert">{error}</p>}
          <div className="first-win-actions">
            {!sessionActive && (
              <button type="submit" className="btn first-win-primary" aria-disabled={!taskTitle.trim() || busy}>
                <Play size={15} fill="currentColor" aria-hidden="true" />
                <span>Start focus</span>
              </button>
            )}
            <button
              type="button"
              className="drift-nudge-btn"
              onClick={() => submitTask(false)}
              aria-disabled={!taskTitle.trim() || busy}
            >
              Save for later
            </button>
            {/* The goal is saved: leaving now is skipping the first step, not cancelling the setup. */}
            <button type="button" className="drift-nudge-btn" onClick={() => dismiss(goal)}>
              Skip
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
