import { useState, useEffect } from 'react';
import { ClipboardList, Target } from 'lucide-react';
import '../styles/review.css';
import { parseIsoDateParts } from '../lib/date-utils';
import {
  loadCycles, loadObjectives, loadKeyResults,
  loadReviews, saveReviews, saveKeyResults, saveCompletedReview,
  getCurrentWeekStart,
  getWeekEndFromStart,
  getEffectiveCurrentValueAsOf,
  type OKRCycle, type Objective, type KeyResult, type WeeklyReview,
} from '../lib/okr-storage';
import { generateId } from '../lib/pomodoro-storage';
import { loadHabits, type Habit } from '../lib/habit-storage';
import { loadTasks, loadHistory, loadSettings, type PomodoroTask, type DailyRecord } from '../lib/pomodoro-storage';
import ReviewWizard from './review/ReviewWizard';
import LinkSessionsModal from './review/LinkSessionsModal';
import LoadingState from './shared/LoadingState';
import { EmptyState } from './shared/EmptyState';
import { Select } from './shared/Select';
import { navigateToSection } from '../lib/navigation';

async function repairReviews(
  loadedReviews: WeeklyReview[],
  loadedKRs: KeyResult[],
  loadedTasks: PomodoroTask[],
  loadedHistory: DailyRecord[],
  focusDur: number,
  loadedHabits: Habit[],
  loadedObjectives: Objective[],
  loadedCycles: OKRCycle[],
): Promise<{ repaired: WeeklyReview[]; changed: boolean }> {
  let changed = false;
  const repaired = loadedReviews.map(r => {
    if (!r.completedAt) return r;
    const startParts = parseIsoDateParts(r.weekStartDate);
    if (!startParts || !parseIsoDateParts(r.weekEndDate)) return r;

    const prevDate = new Date(Date.UTC(startParts.year, startParts.month - 1, startParts.day));
    prevDate.setUTCDate(prevDate.getUTCDate() - 1);
    const previousSunday = prevDate.toISOString().slice(0, 10);

    let entriesChanged = false;
    const updatedEntries = r.entries.map(entry => {
      const kr = loadedKRs.find(k => k.id === entry.keyResultId);
      if (!kr || kr.completionMode === 'manual' || !kr.completionMode) return entry;

      const correctPrev = getEffectiveCurrentValueAsOf(kr, loadedTasks, loadedHistory, previousSunday, focusDur, loadedHabits, loadedObjectives, loadedCycles);
      const correctCurr = getEffectiveCurrentValueAsOf(kr, loadedTasks, loadedHistory, r.weekEndDate, focusDur, loadedHabits, loadedObjectives, loadedCycles);

      if (entry.previousValue !== correctPrev || entry.currentValue !== correctCurr) {
        entriesChanged = true;
        return {
          ...entry,
          previousValue: correctPrev,
          currentValue: correctCurr,
        };
      }
      return entry;
    });

    if (entriesChanged) {
      changed = true;
      return {
        ...r,
        entries: updatedEntries,
      };
    }
    return r;
  });

  return { repaired, changed };
}

// The review tab's week and cycle come from the CycleWeekPicker (only
// finished weeks are selectable there, so no in-progress/future guards
// exist in this component — the 2026-09-07 second-round decision).
export default function ReviewApp({ hideHeader = false, weekStart: weekStartProp = null, cycleId: cycleIdProp = null }: { hideHeader?: boolean; weekStart?: string | null; cycleId?: string | null } = {}) {
  const [isLoading, setIsLoading] = useState(true);
  const [cycles, setCycles] = useState<OKRCycle[]>([]);
  const [objectives, setObjectives] = useState<Objective[]>([]);
  const [keyResults, setKeyResults] = useState<KeyResult[]>([]);
  const [reviews, setReviews] = useState<WeeklyReview[]>([]);
  const [tasks, setTasks] = useState<PomodoroTask[]>([]);
  const [history, setHistory] = useState<DailyRecord[]>([]);
  const [habits, setHabits] = useState<Habit[]>([]);
  const [focusDuration, setFocusDuration] = useState(25);
  const [explicitCycleId, setExplicitCycleId] = useState<string | null>(null);
  const [showLinkModal, setShowLinkModal] = useState(false);

  useEffect(() => {
    async function init() {
      const loadedCycles = await loadCycles();
      const loadedObjectives = await loadObjectives();
      const loadedKRs = await loadKeyResults();
      const loadedReviews = await loadReviews();
      const loadedTasks = await loadTasks();
      const loadedHistory = await loadHistory();
      const loadedHabits = await loadHabits();
      const settings = await loadSettings();
      const focusDur = settings.focusDuration;

      setCycles(loadedCycles);
      setObjectives(loadedObjectives);
      setKeyResults(loadedKRs);
      setReviews(loadedReviews);
      setTasks(loadedTasks);
      setHistory(loadedHistory);
      setHabits(loadedHabits);
      setFocusDuration(focusDur);
      setIsLoading(false);

      // Run review database repair to correct legacy entries timezone-safely
      const { repaired, changed } = await repairReviews(
        loadedReviews,
        loadedKRs,
        loadedTasks,
        loadedHistory,
        focusDur,
        loadedHabits,
        loadedObjectives,
        loadedCycles
      );
      if (changed) {
        setReviews(repaired);
        try {
          await saveReviews(repaired);
        } catch (err) {
          // Persistence rule 3: non-fatal, but never silent.
          console.error('review repair save failed', err);
        }
        // Sync Key Results with the repaired reviews
        const updatedKRs = loadedKRs.map(kr => {
          const krReviews = repaired
            .filter(r => r.completedAt && r.entries.some(e => e.keyResultId === kr.id))
            .sort((a, b) => b.weekStartDate.localeCompare(a.weekStartDate)); // latest first

          if (krReviews.length > 0) {
            const latestReview = krReviews[0];
            const entry = latestReview.entries.find(e => e.keyResultId === kr.id);
            if (entry) {
              return {
                ...kr,
                currentValue: entry.currentValue,
                confidence: entry.confidence,
                updatedAt: new Date().toISOString(),
              };
            }
          }
          return kr;
        });
        setKeyResults(updatedKRs);
        try {
          await saveKeyResults(updatedKRs);
        } catch (err) {
          // Persistence rule 3: non-fatal, but never silent.
          console.error('review repair save failed', err);
        }
      }
    }
    init();
  }, []);

  // Listen to background sync and reload data dynamically
  useEffect(() => {
    async function reloadData() {
      setCycles(await loadCycles());
      setObjectives(await loadObjectives());
      setKeyResults(await loadKeyResults());
      setReviews(await loadReviews());
      setTasks(await loadTasks());
      setHistory(await loadHistory());
      setHabits(await loadHabits());
      const settings = await loadSettings();
      setFocusDuration(settings.focusDuration);
    }

    const handleSync = () => {
      reloadData();
    };

    window.addEventListener('myokr-data-synced', handleSync);
    return () => window.removeEventListener('myokr-data-synced', handleSync);
  }, []);

  // The cycle is the picker's selection; fall back to inferring from the
  // week's START month, then the active cycle (legacy standalone mounts).
  const selectedDate = new Date(weekStartProp ?? getCurrentWeekStart());
  const targetMonth = selectedDate.getUTCMonth();
  const targetYear = selectedDate.getUTCFullYear();

  const inferredCycle = (cycleIdProp && cycles.find(c => c.id === cycleIdProp))
    || cycles.find(c => c.month === targetMonth && c.year === targetYear)
    || cycles.find(c => c.isActive)
    || cycles[0];

  const activeCycle = explicitCycleId
    ? cycles.find(c => c.id === explicitCycleId) || inferredCycle
    : inferredCycle;

  // The CycleWeekPicker drives the week (exclusive weeks, ADR-0019);
  // unset falls back to the current week.
  const weekStart = weekStartProp ?? getCurrentWeekStart();
  const weekEnd = getWeekEndFromStart(weekStart);

  // Check if current week already has a completed review
  const currentWeekReview = reviews.find(
    r => r.weekStartDate === weekStart && r.completedAt
  );

  const todayStr = (() => {
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  })();

  // Draft autosaves land straight in the doc; pull them back so the wizard
  // stays in sync.
  const reloadReviews = async () => {
    try { setReviews(await loadReviews()); } catch (err) { console.error('reviews reload failed', err); }
    // Refresh the picker's review counts / draft hints — a narrow event, not
    // the app-wide sync event (that would reload every listener per keystroke
    // debounce).
    window.dispatchEvent(new CustomEvent('myokr-reviews-changed'));
  };
  const reloadTasks = async () => {
    try { setTasks(await loadTasks()); } catch (err) { console.error('tasks reload failed', err); }
  };

  const syncKeyResultsFromReviews = async (currentReviews: WeeklyReview[], currentKRs: KeyResult[]) => {
    const updatedKRs = currentKRs.map(kr => {
      const krReviews = currentReviews
        .filter(r => r.completedAt && r.entries.some(e => e.keyResultId === kr.id))
        .sort((a, b) => b.weekStartDate.localeCompare(a.weekStartDate)); // latest first

      if (krReviews.length > 0) {
        const latestReview = krReviews[0];
        const entry = latestReview.entries.find(e => e.keyResultId === kr.id);
        if (entry) {
          return {
            ...kr,
            currentValue: entry.currentValue,
            confidence: entry.confidence,
            updatedAt: new Date().toISOString(),
          };
        }
      }
      return kr;
    });
    setKeyResults(updatedKRs);
    try {
      await saveKeyResults(updatedKRs);
    } catch (err) {
      // Persistence rule 3: non-fatal, but never silent.
      console.error('key results sync save failed', err);
    }
  };

  const handleCompleteReview = async (reviewData: Omit<WeeklyReview, 'id'>) => {
    // One review per week: replace whatever exists (draft or completed) in
    // place, then sync KR values from the latest completed reviews.
    const existing = reviews.find(r => r.weekStartDate === reviewData.weekStartDate);
    const review: WeeklyReview = {
      id: existing?.id ?? generateId(),
      ...reviewData,
      completedAt: new Date().toISOString(),
    };
    const updatedReviews = existing
      ? reviews.map(r => r.weekStartDate === review.weekStartDate ? review : r)
      : [...reviews, review];
    setReviews(updatedReviews);
    try { await saveCompletedReview(review); } catch (err) {
      // Persistence rule 3: non-fatal, but never silent.
      console.error('completed review save failed', err);
    }

    // Update Key Result values based on the latest completed review
    await syncKeyResultsFromReviews(updatedReviews, keyResults);

    // The picker's week statuses and "N of M reviewed" live in the parent, so
    // finishing must announce itself the way draft autosaves do — otherwise
    // the cycle list keeps its pre-finish state until the tab is re-entered.
    await reloadReviews();
  };

  if (isLoading) {
    return <LoadingState className="review-container" />;
  }

  if (!activeCycle) {
    return (
      <div className={`review-container${hideHeader ? ' embed-mode' : ''}`}>
        {!hideHeader && (
          <div className="review-header">
            <h2 className="review-header-title"><ClipboardList size={18} className="icon-inline" /> Weekly review</h2>
          </div>
        )}
        <EmptyState
          icon={<Target size={24} />}
          title="No OKR cycle yet"
          message="Create an OKR cycle in Objectives to start weekly reviews."
          actions={[{ label: 'Open Objectives', onClick: () => navigateToSection('objectives'), primary: true }]}
        />
      </div>
    );
  }

  return (
    <div className={`review-container${hideHeader ? ' embed-mode' : ''}`}>
      {!hideHeader && (
        <div className="review-header">
          <h2 className="review-header-title"><ClipboardList size={18} className="icon-inline" /> Weekly review</h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <label style={{ color: 'var(--text-muted)', fontSize: '0.85rem', display: 'inline-flex', alignItems: 'center' }}>
              Cycle:
              <Select
                options={cycles.map(c => ({ value: c.id, label: c.name }))}
                value={activeCycle.id}
                onChange={(cycleId) => setExplicitCycleId(cycleId)}
                ariaLabel="Cycle"
              />
            </label>
          </div>
        </div>
      )}

      {/* No finished week anywhere (e.g. a fresh install mid-week-1): the
          picker has nothing selectable, so the wizard must not render for
          an unfinished week. */}
      {!weekStartProp ? (
        <EmptyState
          icon={<Target size={24} />}
          title="Nothing to review yet"
          message="Weekly reviews open once a full week finishes. Pick a finished week from the cycle picker once one exists."
          actions={[
            { label: 'Focus analytics', onClick: () => navigateToSection('analytics'), primary: true },
            { label: 'Objectives', onClick: () => navigateToSection('objectives') },
          ]}
        />
      ) : (
        <ReviewWizard
          key={`${weekStart}-${activeCycle.id}-${currentWeekReview ? 'done' : 'open'}`}
          weekStart={weekStart}
          weekEnd={weekEnd}
          cycleId={activeCycle.id}
          todayStr={todayStr}
          objectives={objectives}
          keyResults={keyResults}
          tasks={tasks}
          history={history}
          reviews={reviews}
          focusDurationMinutes={focusDuration}
          habits={habits}
          cycles={cycles}
          onComplete={handleCompleteReview}
          onDraftSaved={reloadReviews}
          onLinkSessions={() => setShowLinkModal(true)}
          readOnly={!!currentWeekReview}
        />
      )}

      {showLinkModal && activeCycle && (
        <LinkSessionsModal
          weekStart={weekStart}
          weekEnd={weekEnd}
          cycleId={activeCycle.id}
          tasks={tasks}
          history={history}
          keyResults={keyResults}
          objectives={objectives}
          onClose={() => setShowLinkModal(false)}
          onLinked={async () => {
            setShowLinkModal(false);
            await reloadTasks();
          }}
        />
      )}
    </div>
  );
}
