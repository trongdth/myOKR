import { useState, useEffect, useMemo, useRef } from 'react';
import { Check } from 'lucide-react';
import type { ReviewEntry, ReviewPrompt, WeeklyReview, KeyResult, Objective, OKRCycle } from '../../lib/okr-storage';
import {
  getEffectiveCurrentValueAsOf,
  isDraftReview,
  findReviewForWeek,
  mergeReviewDraftInPlace,
} from '../../lib/okr-storage';
import type { PomodoroTask, DailyRecord } from '../../lib/pomodoro-storage';
import { computeWeekTaskPomos } from '../../lib/pomodoro-storage';
import type { Habit } from '../../lib/habit-storage';
import {
  computeWeekGlance, computeKrMoves, computeAtRiskStreaks, countWeekSessions,
  cycleHasDerivedKrs, buildReflectPrompts,
  type ReviewInsightsInput,
} from '../../lib/review-insights';
import { commitmentForWeek } from '../../lib/review-weeks';
import WeekAtAGlance from './WeekAtAGlance';
import ScoreKeyResults from './ScoreKeyResults';
import ReflectStep from './ReflectStep';
import FinishedReviewSummary, { type SummaryRow } from './FinishedReviewSummary';
import type { ScoreRow } from './ReviewStepKR';

const STEP_LABELS = ['Week at a glance', 'Score key results', 'Reflect'];
const STEP_FOOTNOTES = [
  'Step 1 of 3',
  '',
  'Step 3 of 3 · answers autosave',
];

interface Props {
  weekStart: string;
  weekEnd: string;
  cycleId: string;
  todayStr: string;
  objectives: Objective[];
  keyResults: KeyResult[];
  tasks: PomodoroTask[];
  history: DailyRecord[];
  reviews: WeeklyReview[];
  focusDurationMinutes: number;
  habits: Habit[];
  cycles: OKRCycle[];
  onComplete: (review: Omit<WeeklyReview, 'id'>) => void;
  onDraftSaved?: () => void;
  onLinkSessions?: () => void;
  readOnly?: boolean;
}

export default function ReviewWizard({
  weekStart, weekEnd, cycleId, todayStr,
  objectives, keyResults, tasks, history, reviews, focusDurationMinutes,
  habits, cycles,
  onComplete, onDraftSaved, onLinkSessions, readOnly = false,
}: Props) {
  const cycleObjectives = useMemo(() => objectives.filter(o => o.cycleId === cycleId), [objectives, cycleId]);
  const cycleKRs = useMemo(
    () => keyResults.filter(kr => cycleObjectives.some(o => o.id === kr.objectiveId)),
    [keyResults, cycleObjectives],
  );

  const existing = findReviewForWeek(reviews, weekStart);
  const draft = existing && isDraftReview(existing) ? existing : null;
  // A completed review renders the Finished review summary from what was
  // recorded at finish time — recomputed entries would show later task/KR
  // state, not the week as reviewed.
  const finishedReview = readOnly && existing && !isDraftReview(existing) ? existing : null;

  // Derived key results are live truth: their values are a function of the
  // tasks/history behind them, so linking sessions (or a task landing
  // mid-review) must move the numbers the user is about to score.
  const derivedValues = useMemo(() => {
    const [y, m, dayVal] = weekStart.split('-').map(Number);
    const prevDate = new Date(Date.UTC(y, m - 1, dayVal));
    prevDate.setUTCDate(prevDate.getUTCDate() - 1);
    const previousSunday = prevDate.toISOString().slice(0, 10);

    const map = new Map<string, { previousValue: number; currentValue: number }>();
    for (const kr of cycleKRs) {
      if (kr.completionMode === 'manual' || !kr.completionMode) continue;
      map.set(kr.id, {
        previousValue: getEffectiveCurrentValueAsOf(kr, tasks, history, previousSunday, focusDurationMinutes, habits, objectives, cycles),
        currentValue: getEffectiveCurrentValueAsOf(kr, tasks, history, weekEnd, focusDurationMinutes, habits, objectives, cycles),
      });
    }
    return map;
  }, [cycleKRs, tasks, history, weekStart, weekEnd, focusDurationMinutes, habits, objectives, cycles]);

  const buildFreshEntries = (): ReviewEntry[] => {
    const completedReviews = reviews
      .filter(r => r.completedAt)
      .sort((a, b) => b.weekStartDate.localeCompare(a.weekStartDate));
    return cycleKRs.map(kr => {
      const lastEntry = completedReviews.flatMap(r => r.entries).find(e => e.keyResultId === kr.id);
      const isManual = kr.completionMode === 'manual' || !kr.completionMode;
      const derived = derivedValues.get(kr.id);
      return {
        keyResultId: kr.id,
        previousValue: isManual
          ? (lastEntry ? lastEntry.currentValue : 0)
          : (derived?.previousValue ?? 0),
        currentValue: isManual
          ? kr.currentValue
          : (derived?.currentValue ?? 0),
        confidence: kr.confidence,
      };
    });
  };

  // Entries: an in-progress draft wins; otherwise values carry over from
  // tasks (derived) and the KR itself (manual). Confidence starts unset so
  // "N of M key results scored" is honest.
  const initialEntries = useMemo<ReviewEntry[]>(() => {
    if (draft && draft.entries.length > 0) return draft.entries;
    return buildFreshEntries();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const insightsInput = useMemo<ReviewInsightsInput>(() => ({
    weekStart, weekEnd, todayStr, cycleId,
    tasks, history, habits, keyResults, objectives, cycles, reviews,
    focusDurationMinutes,
  }), [weekStart, weekEnd, todayStr, cycleId, tasks, history, habits, keyResults, objectives, cycles, reviews, focusDurationMinutes]);

  const initialPrompts = useMemo<ReviewPrompt[]>(() => {
    if (draft && draft.prompts && draft.prompts.length > 0) return draft.prompts;
    return buildReflectPrompts(insightsInput);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [entries, setEntries] = useState<ReviewEntry[]>(initialEntries);
  const [prompts, setPrompts] = useState<ReviewPrompt[]>(initialPrompts);
  const [currentStep, setCurrentStep] = useState(() => {
    // Fresh week: start at the glance. Resuming a draft: first step with
    // unanswered work (grilling decision 14).
    if (!draft) return 0;
    const unscored = initialEntries.some(e => e.confidence === 'not_set');
    if (unscored) return 1;
    const unanswered = initialPrompts.some(p => !p.answer.trim());
    if (unanswered) return 2;
    return 0;
  });

  // Keep the derived rows in step with the data behind them. Only their
  // values move — a manual value, a confidence or a note is the user's.
  // Read-only renders the frozen stored review; refreshing entries there
  // would dirty a draft that must not be written.
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const promptsRef = useRef(prompts);
  promptsRef.current = prompts;
  const editSeqRef = useRef(0);
  const dirtyEntryRevRef = useRef<Map<string, number>>(new Map());
  const dirtyPromptRevRef = useRef<Map<string, number>>(new Map());
  const dirtyDerivedRevRef = useRef<Map<string, number>>(new Map());
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const [autosaveTick, setAutosaveTick] = useState(0);
  const lastSavedDraftSigRef = useRef<string | null>(
    draft ? JSON.stringify({ entries: draft.entries, prompts: draft.prompts ?? [] }) : null,
  );
  useEffect(() => {
    if (readOnly) return;
    const prev = entriesRef.current;
    let changed = false;
    const changedDerivedIds: string[] = [];
    const next = prev.map(entry => {
      const derived = derivedValues.get(entry.keyResultId);
      if (!derived) return entry;
      if (entry.currentValue === derived.currentValue && entry.previousValue === derived.previousValue) return entry;
      changed = true;
      changedDerivedIds.push(entry.keyResultId);
      return { ...entry, currentValue: derived.currentValue, previousValue: derived.previousValue };
    });
    if (!changed) return;
    // Only refresh an already-persisted draft; avoid creating or resurrecting
    // a deleted draft solely from an external task/habit sync.
    if (draftRef.current !== null) {
      for (const id of changedDerivedIds) dirtyDerivedRevRef.current.set(id, ++editSeqRef.current);
      dirtyRef.current = true;
    }
    setEntries(next);
  }, [derivedValues, readOnly]);

  const glance = useMemo(() => computeWeekGlance(insightsInput), [insightsInput]);
  const moves = useMemo(() => computeKrMoves(insightsInput), [insightsInput]);
  const unlinked = useMemo(() => countWeekSessions(insightsInput), [insightsInput]);
  const streaks = useMemo(() => computeAtRiskStreaks(reviews, weekStart), [reviews, weekStart]);
  // "Last week you committed to": the One change answered for this week (RFC 0003 rule).
  const commitment = useMemo(() => commitmentForWeek(reviews, weekStart), [reviews, weekStart]);
  const showLinkBanner = useMemo(() => cycleHasDerivedKrs(insightsInput), [insightsInput]);

  const pomodoroStats = useMemo(() => {
    const weekDays = history.filter(r => r.date >= weekStart && r.date <= weekEnd);
    const taskMap = new Map(tasks.map(t => [t.id, t]));
    const weekTaskPomos = computeWeekTaskPomos(history, weekStart, weekEnd);
    const pomodorosByKeyResult: Record<string, number> = {};
    for (const kr of cycleKRs) {
      pomodorosByKeyResult[kr.id] = [...weekTaskPomos.entries()]
        .filter(([taskId]) => taskMap.get(taskId)?.keyResultId === kr.id)
        .reduce((s, [, pomos]) => s + pomos, 0);
    }
    return {
      totalPomodoros: weekDays.reduce((s, d) => s + d.completedPomodoros, 0),
      totalFocusMinutes: weekDays.reduce((s, d) => s + d.totalFocusMinutes, 0),
      tasksCompleted: tasks.filter(t =>
        t.isCompleted && t.completedAt && t.completedAt.slice(0, 10) >= weekStart && t.completedAt.slice(0, 10) <= weekEnd).length,
      pomodorosByKeyResult,
    };
  }, [history, tasks, cycleKRs, weekStart, weekEnd]);

  // Both of these are per-week, not per-row: hoisted out of the map so they
  // are built once per render instead of once per key result.
  const scoreRowTaskMap = useMemo(() => new Map(tasks.map(t => [t.id, t])), [tasks]);
  const scoreRowWeekPomos = useMemo(
    () => computeWeekTaskPomos(history, weekStart, weekEnd),
    [history, weekStart, weekEnd],
  );

  const scoreRows: ScoreRow[] = useMemo(() => entries
    .map((entry): ScoreRow | null => {
      const kr = cycleKRs.find(k => k.id === entry.keyResultId);
      const objective = cycleObjectives.find(o => o.id === kr?.objectiveId);
      if (!kr || !objective) return null;
      const linkedTasksThisWeek = [...scoreRowWeekPomos.entries()]
        .filter(([taskId]) => scoreRowTaskMap.get(taskId)?.keyResultId === kr.id)
        .map(([taskId, pomos]) => ({ task: scoreRowTaskMap.get(taskId) ?? null, pomos }))
        .sort((a, b) => b.pomos - a.pomos);
      return {
        entry, keyResult: kr, objective, linkedTasksThisWeek,
        atRiskWeeksRunning: streaks.get(kr.id) ?? 0,
      };
    })
    .filter((r): r is ScoreRow => r !== null), [entries, cycleKRs, cycleObjectives, scoreRowTaskMap, scoreRowWeekPomos, streaks]);

  // ===== autosave (debounced; fire-and-forget per persistence rule 3) =====
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [externalDeleteNotice, setExternalDeleteNotice] = useState(false);
  const dirtyRef = useRef(false);
  const draftRef = useRef<WeeklyReview | null>(draft);
  const persistedDraftExistsRef = useRef<boolean>(draft !== null);
  const timerRef = useRef<number | undefined>(undefined);
  const externalResetGenRef = useRef(0);

  // Latest state for the unmount flush (refs stay fresh across renders).
  const latestRef = useRef({ entries, prompts, pomodoroStats, weekStart, weekEnd, cycleId });
  latestRef.current = { entries, prompts, pomodoroStats, weekStart, weekEnd, cycleId };

  // Reconcile external draft changes / deletions arriving via `myokr-data-synced`
  // without clobbering locally edited entries or prompts (and without resurrecting deleted drafts).
  useEffect(() => {
    if (readOnly) return;
    const incomingSig = draft ? JSON.stringify({ entries: draft.entries, prompts: draft.prompts ?? [] }) : null;
    if (incomingSig === lastSavedDraftSigRef.current) return;
    lastSavedDraftSigRef.current = incomingSig;

    if (!draft) {
      const hadUserDirty = dirtyEntryRevRef.current.size > 0 || dirtyPromptRevRef.current.size > 0;
      const hadPersistedDraft = persistedDraftExistsRef.current;
      externalResetGenRef.current += 1;
      persistedDraftExistsRef.current = false;
      draftRef.current = null;
      dirtyRef.current = false;
      dirtyEntryRevRef.current.clear();
      dirtyPromptRevRef.current.clear();
      dirtyDerivedRevRef.current.clear();
      window.clearTimeout(timerRef.current);
      setSaveState('idle');
      if (hadUserDirty && hadPersistedDraft) {
        setExternalDeleteNotice(true);
      } else {
        setExternalDeleteNotice(false);
        setEntries(buildFreshEntries());
        setPrompts(buildReflectPrompts(insightsInput));
      }
      return;
    }

    setExternalDeleteNotice(false);
    persistedDraftExistsRef.current = true;
    draftRef.current = draft;
    const curEntryMap = new Map(entriesRef.current.map(e => [e.keyResultId, e]));
    const rebasedEntries = draft.entries.map(e => {
      if (dirtyEntryRevRef.current.has(e.keyResultId) && curEntryMap.has(e.keyResultId)) {
        return curEntryMap.get(e.keyResultId)!;
      }
      const derived = derivedValues.get(e.keyResultId);
      if (derived && (e.currentValue !== derived.currentValue || e.previousValue !== derived.previousValue)) {
        dirtyDerivedRevRef.current.set(e.keyResultId, ++editSeqRef.current);
        dirtyRef.current = true;
        return { ...e, currentValue: derived.currentValue, previousValue: derived.previousValue };
      }
      return e;
    });
    const curPromptMap = new Map(promptsRef.current.map(p => [p.id, p]));
    const incomingPrompts = draft.prompts && draft.prompts.length > 0 ? draft.prompts : promptsRef.current;
    const rebasedPrompts = incomingPrompts.map(p =>
      dirtyPromptRevRef.current.has(p.id) && curPromptMap.has(p.id)
        ? curPromptMap.get(p.id)!
        : p,
    );
    if (
      dirtyEntryRevRef.current.size === 0 &&
      dirtyPromptRevRef.current.size === 0 &&
      dirtyDerivedRevRef.current.size === 0
    ) {
      dirtyRef.current = false;
    }
    setEntries(rebasedEntries);
    setPrompts(rebasedPrompts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, readOnly]);

  useEffect(() => {
    if (readOnly || !dirtyRef.current) return;
    setSaveState('saving');
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      const scheduledResetGen = externalResetGenRef.current;
      saveChainRef.current = saveChainRef.current.then(async () => {
        if (readOnly || !dirtyRef.current || scheduledResetGen !== externalResetGenRef.current) return;
        // Read through latestRef at execution time so queued saves persist the freshest values.
        const l = latestRef.current;
        const requireExisting = persistedDraftExistsRef.current;
        const next: WeeklyReview = {
          id: draftRef.current?.id ?? `draft-${l.weekStart}`,
          weekStartDate: l.weekStart,
          weekEndDate: l.weekEnd,
          cycleId: l.cycleId,
          entries: l.entries,
          prompts: l.prompts,
          pomodoroStats: l.pomodoroStats,
        };
        const snapEntries = new Map(dirtyEntryRevRef.current);
        const snapPrompts = new Map(dirtyPromptRevRef.current);
        const snapDerived = new Map(dirtyDerivedRevRef.current);
        try {
          const { review: saved, deletedExternally } = await mergeReviewDraftInPlace(
            next,
            new Set(snapEntries.keys()),
            new Set(snapPrompts.keys()),
            new Set(snapDerived.keys()),
            { requireExisting },
          );
          if (deletedExternally) {
            externalResetGenRef.current += 1;
            persistedDraftExistsRef.current = false;
            draftRef.current = null;
            lastSavedDraftSigRef.current = null;
            dirtyRef.current = false;
            dirtyEntryRevRef.current.clear();
            dirtyPromptRevRef.current.clear();
            dirtyDerivedRevRef.current.clear();
            window.clearTimeout(timerRef.current);
            setSaveState('idle');
            setExternalDeleteNotice(true);
            return;
          }
          if (saved) {
            persistedDraftExistsRef.current = true;
            draftRef.current = saved;
            lastSavedDraftSigRef.current = JSON.stringify({ entries: saved.entries, prompts: saved.prompts ?? [] });
          }
          const clearUnmodified = (target: Map<string, number>, snap: ReadonlyMap<string, number>) => {
            for (const [id, rev] of snap) {
              if (target.get(id) === rev) target.delete(id);
            }
          };
          clearUnmodified(dirtyEntryRevRef.current, snapEntries);
          clearUnmodified(dirtyPromptRevRef.current, snapPrompts);
          clearUnmodified(dirtyDerivedRevRef.current, snapDerived);
          const stillDirty =
            dirtyEntryRevRef.current.size > 0 ||
            dirtyPromptRevRef.current.size > 0 ||
            dirtyDerivedRevRef.current.size > 0;
          dirtyRef.current = stillDirty;
          if (stillDirty) {
            setSaveState('saving');
            setAutosaveTick(t => t + 1);
          } else {
            setSaveState('saved');
          }
          onDraftSaved?.();
        } catch (err) {
          // Persistence rule 3: non-fatal, but never silent.
          console.error('review draft autosave failed', err);
          setSaveState('idle');
        }
      });
    }, 1000);
    return () => window.clearTimeout(timerRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, prompts, autosaveTick]);

  // Week switch / unmount with pending edits: flush instead of dropping the
  // last keystroke (the debounce effect's cleanup only cancels the timer).
  useEffect(() => () => {
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    const scheduledResetGen = externalResetGenRef.current;
    const requireExisting = persistedDraftExistsRef.current;
    const snapEntries = new Set(dirtyEntryRevRef.current.keys());
    const snapPrompts = new Set(dirtyPromptRevRef.current.keys());
    const snapDerived = new Set(dirtyDerivedRevRef.current.keys());
    const l = latestRef.current;
    saveChainRef.current.then(async () => {
      if (scheduledResetGen !== externalResetGenRef.current) return null;
      return await mergeReviewDraftInPlace(
        {
          id: draftRef.current?.id ?? `draft-${l.weekStart}`,
          weekStartDate: l.weekStart,
          weekEndDate: l.weekEnd,
          cycleId: l.cycleId,
          entries: l.entries,
          prompts: l.prompts,
          pomodoroStats: l.pomodoroStats,
        },
        snapEntries,
        snapPrompts,
        snapDerived,
        { requireExisting },
      );
    }).then((res) => {
      if (res?.review) onDraftSaved?.();
    }).catch(err => {
      // Persistence rule 3: non-fatal, but never silent.
      console.error('review draft flush failed', err);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const updateEntry = (keyResultId: string, updated: ReviewEntry) => {
    dirtyEntryRevRef.current.set(keyResultId, ++editSeqRef.current);
    dirtyRef.current = true;
    setExternalDeleteNotice(false);
    setEntries(prev => prev.map(e => e.keyResultId === keyResultId ? updated : e));
  };
  const updatePrompt = (promptId: string, answer: string) => {
    dirtyPromptRevRef.current.set(promptId, ++editSeqRef.current);
    dirtyRef.current = true;
    setExternalDeleteNotice(false);
    setPrompts(prev => prev.map(p => p.id === promptId ? { ...p, answer } : p));
  };

  // Tab-strip badge (step N/3 on the Weekly review tab); a finished review
  // clears it — its steps are done, none remain (round 3).
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('myokr-review-step', {
      detail: readOnly
        ? { step: null }
        : { step: currentStep + 1, total: STEP_LABELS.length },
    }));
  }, [readOnly, currentStep]);

  const summaryRows = useMemo<SummaryRow[]>(() => {
    if (!finishedReview) return [];
    return finishedReview.entries
      .map((entry): SummaryRow | null => {
        const kr = cycleKRs.find(k => k.id === entry.keyResultId);
        return kr ? { entry, keyResult: kr } : null;
      })
      .filter((r): r is SummaryRow => r !== null);
  }, [finishedReview, cycleKRs]);

  // Stored stats drive the finished card/panel; normalizeReview guarantees
  // the object on load, so a finishedReview always has one.
  const finishedStats = finishedReview
    ? finishedReview.pomodoroStats
    : { totalPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, pomodorosByKeyResult: {} };

  const scoredCount = entries.filter(e => e.confidence !== 'not_set').length;

  const handleComplete = () => {
    window.clearTimeout(timerRef.current);
    onComplete({
      weekStartDate: weekStart,
      weekEndDate: weekEnd,
      cycleId,
      entries,
      prompts,
      pomodoroStats,
    });
  };

  // Finished mode: the whole review on one page (round 3). The step rail
  // becomes checked, non-clickable markers — no step state exists here.
  if (readOnly) {
    return (
      <div className="review-wizard rw-wizard">
        <div className="rw-columns">
          <div className="rw-side">
            <div className="rw-done-rail" aria-label="Review steps">
              {STEP_LABELS.map(label => (
                <div key={label} className="rw-done-marker">
                  <span className="rw-done-check"><Check size={13} strokeWidth={3} /></span>
                  <span>{label}</span>
                </div>
              ))}
            </div>
            <div className="rw-week-card">
              <span className="rw-panel-title">That week</span>
              <div className="rw-week-card-rows">
                {/* Frozen at finish (stored stats) — except habits %, which
                    the review never stored and habit history is stable. */}
                <div><strong>{finishedStats.totalPomodoros}</strong> sessions</div>
                <div><strong>{finishedStats.totalFocusMinutes}<span className="rw-stat-unit">m</span></strong> focus</div>
                <div><strong>{finishedStats.tasksCompleted}</strong> tasks done</div>
                <div><strong className="rw-week-card-habits">{glance.habitsPct !== null ? `${glance.habitsPct}%` : '—'}</strong> habits</div>
              </div>
            </div>
          </div>
          <div className="rw-main">
            <FinishedReviewSummary
              rows={summaryRows}
              prompts={finishedReview?.prompts ?? []}
              stats={finishedStats}
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="review-wizard rw-wizard">
      <div className="rw-columns">
        <div className="rw-side">
          <div className="rw-rail" role="tablist" aria-label="Review steps">
            {STEP_LABELS.map((label, i) => (
              <button
                key={label}
                type="button"
                role="tab"
                aria-selected={currentStep === i}
                className={`rw-rail-item${currentStep === i ? ' current' : ''}${i < currentStep ? ' done' : ''}`}
                onClick={() => setCurrentStep(i)}
              >
                <span className="rw-rail-num">{i < currentStep ? <Check size={13} strokeWidth={3} /> : i + 1}</span>
                <span>{label}</span>
              </button>
            ))}
          </div>

          {currentStep > 0 && (
            <div className="rw-week-card">
              <span className="rw-panel-title">This week</span>
              <div className="rw-week-card-rows">
                <div><strong>{glance.sessions}</strong> sessions</div>
                <div><strong>{glance.focusMinutes}<span className="rw-stat-unit">m</span></strong> focus</div>
                <div><strong>{glance.tasksDone}</strong> tasks done</div>
                <div><strong className="rw-week-card-habits">{glance.habitsPct !== null ? `${glance.habitsPct}%` : '—'}</strong> habits</div>
              </div>
              <div className="rw-week-card-bar" aria-hidden="true">
                <div
                  className="rw-week-card-bar-fill"
                  style={{ width: `${unlinked.totalSessions > 0 ? Math.round((unlinked.linkedToCycle / unlinked.totalSessions) * 100) : 0}%` }}
                />
              </div>
              <span className="rw-week-card-sub">
                {unlinked.linkedToCycle} linked to this cycle's KRs · {unlinked.unlinked} unlinked or other cycles
              </span>
            </div>
          )}
        </div>

        <div className="rw-main">
          <div className="rw-save-row">
            <span className={`rw-save-indicator${saveState === 'saved' ? ' saved' : ''}`} data-state={saveState}>
              {saveState === 'saved' && <Check size={12} className="icon-inline" />}
              {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Saved just now' : 'Nothing to save yet'}
            </span>
          </div>

          {externalDeleteNotice && (
            <div className="rw-external-delete-notice" role="status">
              This draft was deleted externally. Edit any field to start a new draft.
            </div>
          )}

          {currentStep === 0 && (
            <WeekAtAGlance
              glance={glance}
              moves={moves}
              commitment={commitment}
              unlinked={unlinked}
              showLinkBanner={showLinkBanner}
              onLinkSessions={onLinkSessions}
            />
          )}
          {currentStep === 1 && (
            <ScoreKeyResults rows={scoreRows} onChange={updateEntry} />
          )}
          {currentStep === 2 && (
            <ReflectStep
              prompts={prompts}
              onChange={updatePrompt}
              moverDelta={[...moves.moves].filter(m => m.delta > 0).sort((a, b) => b.delta - a.delta)[0]?.delta}
            />
          )}

          <div className="rw-footer">
            <span className="rw-footer-note">
              {currentStep === 1
                ? `${scoredCount} of ${entries.length} key result${entries.length !== 1 ? 's' : ''} scored`
                : STEP_FOOTNOTES[currentStep]}
            </span>
            <div className="rw-footer-actions">
              {currentStep > 0 && (
                <button type="button" className="rw-btn" onClick={() => setCurrentStep(currentStep - 1)}>Back</button>
              )}
              {currentStep < 2 ? (
                <button type="button" className="rw-btn primary" onClick={() => setCurrentStep(currentStep + 1)}>
                  {currentStep === 0 ? 'Score key results' : 'Continue to reflection'}
                </button>
              ) : (
                <button type="button" className="rw-btn primary" onClick={handleComplete}>Finish review</button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
