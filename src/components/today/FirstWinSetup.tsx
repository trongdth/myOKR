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
  /** Skip when it opened by itself, Cancel when the user opened it. */
  dismissLabel: 'Skip' | 'Cancel';
  /** A focus session is running or paused: Start focus would credit it to the new task. */
  sessionActive: boolean;
  /** Writes the goal; null when it could not be saved. */
  onCreateGoal: (goal: FirstWinGoalInput) => Promise<FirstWinGoalDone | null>;
  /** Writes the first task; false when it could not be saved. */
  onCreateTask: (task: { taskId: string; title: string; krId: string; start: boolean }) => Promise<boolean>;
  /** The flow ended. `goal` is set once step 1 was saved. */
  onClose: (how: FirstWinClose, goal: FirstWinGoalDone | null) => void;
  onAnnounce: (message: string) => void;
  /** The user typed in a field: a sync that brings goals in must not close the setup. */
  onTouched?: () => void;
}

/**
 * RFC 0004 First-Win setup: one goal that tracks itself, then one action now.
 * It lives in the NOW area of Day plan, writes each step when it finishes, and
 * every step skips in one click. Only Start focus is a primary action here.
 */
export default function FirstWinSetup({
  dismissLabel, sessionActive, onCreateGoal, onCreateTask, onClose, onAnnounce, onTouched,
}: FirstWinSetupProps) {
  const headingId = useId();
  const rootRef = useRef<HTMLElement>(null);
  const objectiveRef = useRef<HTMLInputElement>(null);
  const taskRef = useRef<HTMLInputElement>(null);
  const ids = useRef({ objective: generateId(), keyResult: generateId(), habit: generateId(), task: generateId() });
  // A ref guard as well as state: two clicks in one frame both see busy === false.
  const busyRef = useRef(false);

  const [step, setStep] = useState<1 | 2>(1);
  const [objectiveTitle, setObjectiveTitle] = useState('');
  const [krTitle, setKrTitle] = useState('');
  const [habitName, setHabitName] = useState<string | null>(null); // null: follows the key result title
  const [taskTitle, setTaskTitle] = useState('');
  const [goal, setGoal] = useState<FirstWinGoalDone | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draft = useKrDraft('focus_pomodoros');

  const isHabit = draft.mode === 'habit';
  const twoSteps = draft.mode !== 'habit' && draft.mode !== 'manual';
  const habitValue = habitName ?? krTitle;
  const valid = objectiveTitle.trim() !== '' && krTitle.trim() !== '' && (!isHabit || habitValue.trim() !== '');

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

  const submitGoal = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    let done: FirstWinGoalDone | null = null;
    try {
      done = await onCreateGoal({
        objectiveId: ids.current.objective,
        keyResultId: ids.current.keyResult,
        habitId: isHabit ? ids.current.habit : undefined,
        objectiveTitle: objectiveTitle.trim(),
        krTitle: krTitle.trim(),
        mode: draft.mode,
        targetValue: normalizeKrDraft(draft).targetValue,
        habitName: isHabit ? habitValue.trim() : undefined,
      });
    } catch (err) {
      console.error('Failed to save the first goal:', err);
    }
    busyRef.current = false;
    setBusy(false);
    if (!done) {
      setError("Couldn't save the goal. Try again.");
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
    const title = taskTitle.trim();
    if (!title || !goal || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    let ok = false;
    try {
      ok = await onCreateTask({ taskId: ids.current.task, title, krId: goal.krId, start });
    } catch (err) {
      console.error('Failed to save the first task:', err);
    }
    busyRef.current = false;
    setBusy(false);
    if (!ok) {
      setError("Couldn't save the task. Try again.");
      return;
    }
    onClose('task', goal);
  };

  return (
    <section ref={rootRef} className="first-win" aria-labelledby={headingId}>
      <h2 id={headingId} className="first-win-title">Start this month with one measurable goal</h2>

      {step === 1 ? (
        <form className="first-win-form" onSubmit={submitGoal}>
          <p className="first-win-step">{twoSteps ? 'Step 1 of 2: Objective & key result' : 'Objective & key result'}</p>

          <label className="first-win-field">
            <span className="first-win-label">Objective</span>
            <input
              ref={objectiveRef}
              type="text"
              className="drift-nudge-input"
              placeholder="e.g. Ship the v2 retention loop"
              value={objectiveTitle}
              maxLength={TITLE_MAX}
              onChange={e => { onTouched?.(); setObjectiveTitle(e.target.value); }}
            />
          </label>
          <label className="first-win-field">
            <span className="first-win-label">Key result</span>
            <input
              type="text"
              className="drift-nudge-input"
              placeholder="e.g. Finish 20 focus pomodoros"
              value={krTitle}
              maxLength={TITLE_MAX}
              onChange={e => { onTouched?.(); setKrTitle(e.target.value); }}
            />
          </label>
          <div className="first-win-field" role="group" aria-label="Track by">
            <span className="first-win-label" aria-hidden="true">Track by</span>
            <div className="first-win-track"><KrDraftControls draft={draft} /></div>
          </div>
          {isHabit && (
            <label className="first-win-field">
              <span className="first-win-label">Habit</span>
              <input
                type="text"
                className="drift-nudge-input"
                value={habitValue}
                maxLength={TITLE_MAX}
                onChange={e => { onTouched?.(); setHabitName(e.target.value); }}
              />
            </label>
          )}

          {error && <p className="first-win-error" role="alert">{error}</p>}
          <div className="first-win-actions">
            <button type="submit" className="btn first-win-primary" disabled={!valid || busy}>
              {twoSteps ? 'Next: add first action' : 'Create goal'}
            </button>
            <button type="button" className="drift-nudge-btn" onClick={() => onClose('skip', null)} disabled={busy}>
              {dismissLabel}
            </button>
          </div>
        </form>
      ) : (
        <form
          className="first-win-form"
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
              className="drift-nudge-input"
              placeholder={`First step for ${goal?.krTitle ?? 'this key result'}`}
              value={taskTitle}
              maxLength={TITLE_MAX}
              onChange={e => { onTouched?.(); setTaskTitle(e.target.value); }}
            />
          </label>
          {error && <p className="first-win-error" role="alert">{error}</p>}
          <div className="first-win-actions">
            {!sessionActive && (
              <button type="submit" className="btn first-win-primary" disabled={!taskTitle.trim() || busy}>
                <Play size={15} fill="currentColor" aria-hidden="true" />
                <span>Start focus</span>
              </button>
            )}
            <button
              type="button"
              className="drift-nudge-btn"
              onClick={() => submitTask(false)}
              disabled={!taskTitle.trim() || busy}
            >
              Save for later
            </button>
            <button type="button" className="drift-nudge-btn" onClick={() => onClose('skip', goal)} disabled={busy}>
              {dismissLabel}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
