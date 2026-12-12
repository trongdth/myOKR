import { useState, useEffect, useRef } from 'react';
import { Check, PenLine } from 'lucide-react';
import ProgressTabStrip, { ProgressHeader, formatWeekLabel, type ProgressTab } from './progress/ProgressTabStrip';
import Analytics from './pomodoro/Analytics';
import ReviewApp from './ReviewApp';
import ObjectivesProgressTab from './progress/objectives/ObjectivesProgressTab';
import CycleWeekPicker, { defaultReviewSelection, type CycleWeekSelection } from './progress/CycleWeekPicker';
import ConfirmModal from './ConfirmModal';
import { cycleDisplayName, getActiveCycle, loadCycles, loadReviews, reopenReview, type OKRCycle, type WeeklyReview } from '../lib/okr-storage';
import { getCycleClosedDate } from '../lib/cycle-windows';
import { getLocalDateString } from '../lib/pomodoro-storage';
import {
  consumePendingObjectiveFocus,
  peekPendingObjectiveFocus,
  type ObjectiveFocusTarget,
} from '../lib/navigation';
import { useSession } from './session/SessionProvider';
import '../styles/progress.css';

interface ProgressAppProps {
  tab: ProgressTab;
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatClosedLabel(closedDate: string): string {
  const [, mm, dd] = closedDate.split('-').map(Number);
  return `Cycle closed ${dd} ${MONTHS_SHORT[mm - 1]}`;
}

const WDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// "Completed Sun 26 Apr, 20:14" — the finished review's header line
// (local time; completed-date only, no duration — round 3).
function formatCompletedLine(iso: string): string {
  const d = new Date(iso);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `Completed ${WDAYS_SHORT[d.getDay()]} ${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}, ${hh}:${mm}`;
}

export default function ProgressApp({ tab }: ProgressAppProps) {
  const [activeCycle, setActiveCycle] = useState<OKRCycle | null>(null);
  const [cycles, setCycles] = useState<OKRCycle[]>([]);
  // The Objectives tab scopes a whole cycle via its own cycle-only picker
  // (no week option — R3 spec). Null until cycles load, then the active cycle.
  const [objCycleId, setObjCycleId] = useState<string | null>(null);
  const [reviewReviews, setReviewReviews] = useState<WeeklyReview[]>([]);
  const [selectedWeek, setSelectedWeek] = useState<number | 'all' | null>('all');
  // The Weekly review tab owns its two-level picker; analytics/objectives
  // keep the strip's week Select (one selector per tab, 2026-09-07).
  const [reviewSelection, setReviewSelection] = useState<CycleWeekSelection | null>(null);
  const reviewTouchedRef = useRef(false);
  const [showReopenConfirm, setShowReopenConfirm] = useState(false);
  const [focusRequestSeq, setFocusRequestSeq] = useState(0);
  const { history, tasks, settings } = useSession();

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      Promise.all([getActiveCycle(), loadCycles(), loadReviews()])
        .then(([active, all, reviews]) => {
          if (cancelled) return;
          setActiveCycle(active);
          setCycles(all);
          setReviewReviews(reviews);
        })
        .catch(() => { if (!cancelled) setActiveCycle(null); });
    };
    load();
    window.addEventListener('myokr-data-synced', load);
    return () => {
      cancelled = true;
      window.removeEventListener('myokr-data-synced', load);
    };
  }, []);

  // Draft autosaves refresh only the picker's data (counts / draft hints) —
  // not the app-wide reload the sync event triggers.
  useEffect(() => {
    let cancelled = false;
    const refreshReviews = () => {
      loadReviews()
        .then(reviews => { if (!cancelled) setReviewReviews(reviews); })
        .catch(() => { /* non-fatal */ });
    };
    window.addEventListener('myokr-reviews-changed', refreshReviews);
    return () => {
      cancelled = true;
      window.removeEventListener('myokr-reviews-changed', refreshReviews);
    };
  }, []);

  // Default review selection: newest cycle's most recent finished week, with
  // older-cycle fallback — computed until the user commits their own choice.
  const todayISO = getLocalDateString();
  useEffect(() => {
    if (reviewTouchedRef.current) return;
    const sel = defaultReviewSelection(cycles, todayISO);
    if (sel) {
      setReviewSelection(prev =>
        prev && prev.cycleId === sel.cycleId && prev.weekStart === sel.weekStart ? prev : sel);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cycles, todayISO]);

  const handleReviewCommit = (sel: CycleWeekSelection) => {
    reviewTouchedRef.current = true;
    setReviewSelection(sel);
  };

  useEffect(() => {
    const handleObjectiveFocus = (e: Event) => {
      const detail = (e as CustomEvent<ObjectiveFocusTarget | undefined>).detail;
      if (detail?.cycleId && cycles.some(c => c.id === detail.cycleId)) {
        setObjCycleId(detail.cycleId);
      }
      setFocusRequestSeq(s => s + 1);
    };
    window.addEventListener('myokr-objective-focus', handleObjectiveFocus);
    return () => window.removeEventListener('myokr-objective-focus', handleObjectiveFocus);
  }, [cycles]);

  // Seed the Objectives picker once cycles load (honoring any pending deep-link
  // target first), and re-validate whenever the cycle set reloads (sync event).
  useEffect(() => {
    if (cycles.length === 0) return;
    const pending = peekPendingObjectiveFocus();
    if (pending) {
      if (cycles.some(c => c.id === pending.cycleId)) {
        if (objCycleId !== pending.cycleId) setObjCycleId(pending.cycleId);
        return;
      }
      consumePendingObjectiveFocus();
    }
    if (objCycleId == null || !cycles.some(c => c.id === objCycleId)) {
      setObjCycleId(activeCycle?.id ?? cycles[0].id);
    }
  }, [cycles, activeCycle, objCycleId, focusRequestSeq]);

  const objCycle = cycles.find(c => c.id === objCycleId) ?? activeCycle;

  // The Weekly review tab needs the selected week for its h1; the Objectives
  // tab now titles the cycle itself (R3 spec) — no week h1, no CYCLE ELAPSED.
  const reviewCycle = cycles.find(c => c.id === reviewSelection?.cycleId) ?? null;
  const reviewClosedDate = reviewCycle ? getCycleClosedDate(reviewCycle) : null;
  const showClosedBadge = tab === 'weekly-review' && !!reviewClosedDate && reviewClosedDate < todayISO;

  // The selected week's completed review drives the finished-state chrome:
  // ✓ Reviewed chip + completed line; the Reopen button shares this state.
  const finishedReview = tab === 'weekly-review' && reviewSelection
    ? reviewReviews.find(r => r.weekStartDate === reviewSelection.weekStart && r.completedAt)
    : undefined;

  // Reopen (round 3): the confirmed clear of the selected week's completion
  // stamp. Act first — the modal is already closed when the write starts —
  // then persist fire-and-forget (persistence rule 3) and let the sync
  // event reload every listener.
  const handleReopenReview = () => {
    if (!reviewSelection) return;
    reopenReview(reviewSelection.weekStart)
      .then(() => window.dispatchEvent(new CustomEvent('myokr-data-synced')))
      .catch(console.error);
  };

  const headerTitle = (() => {
    if (tab === 'weekly-review') return reviewSelection ? formatWeekLabel(reviewSelection.weekStart) : undefined;
    if (tab === 'objectives-progress') return objCycle ? cycleDisplayName(objCycle) : undefined;
    return undefined;
  })();

  // The header's top-right slot: a finished review's Reopen button owns it;
  // otherwise a closed cycle shows its badge; otherwise nothing.
  const headerRight = (() => {
    if (finishedReview) {
      return (
        <button type="button" className="rw-reopen-btn" onClick={() => setShowReopenConfirm(true)}>
          <PenLine size={14} className="icon-inline" /> Reopen review
        </button>
      );
    }
    if (showClosedBadge) return <span className="rw-closed-badge">{formatClosedLabel(reviewClosedDate!)}</span>;
    return undefined;
  })();

  return (
    <div className="pomodoro-container progress-shell">
      <div className="progress-shell-inner">
        <ProgressHeader
          activeCycle={activeCycle}
          title={headerTitle}
          alignEnd={!!finishedReview}
          badge={finishedReview ? (
            <span className="rw-reviewed-badge"><Check size={12} strokeWidth={3} /> Reviewed</span>
          ) : undefined}
          subtitle={finishedReview ? (
            <p className="rw-completed-line">{formatCompletedLine(finishedReview.completedAt!)}</p>
          ) : undefined}
          right={headerRight}
        />
        {finishedReview && (
          <ConfirmModal
            isOpen={showReopenConfirm}
            onClose={() => setShowReopenConfirm(false)}
            onConfirm={handleReopenReview}
            title="Reopen review"
            message={reviewSelection
              ? `“${formatWeekLabel(reviewSelection.weekStart)}” returns to a draft. Your answers stay, and key results re-sync when you finish it again.`
              : ''}
            confirmText="Reopen"
            cancelText="Cancel"
            danger={false}
          />
        )}
        <ProgressTabStrip
          active={tab}
          activeCycle={activeCycle}
          selectedWeek={selectedWeek}
          onSelectWeek={setSelectedWeek}
          cycles={cycles}
          selectedCycleId={objCycleId}
          onSelectCycle={setObjCycleId}
          reviewPicker={
            <CycleWeekPicker
              cycles={cycles}
              reviews={reviewReviews}
              selected={reviewSelection}
              todayStr={todayISO}
              onCommit={handleReviewCommit}
            />
          }
        />
        {tab === 'analytics' && (
          <Analytics
            history={history}
            tasks={tasks}
            settings={settings}
            activeCycle={activeCycle}
            selectedWeek={selectedWeek}
            onSelectWeek={setSelectedWeek}
          />
        )}
        {tab === 'objectives-progress' && (
          <ObjectivesProgressTab
            cycle={objCycle}
            tasks={tasks}
            history={history}
            focusDurationMinutes={settings.focusDuration}
            focusRequestSeq={focusRequestSeq}
          />
        )}
        {tab === 'weekly-review' && (
          <ReviewApp hideHeader weekStart={reviewSelection?.weekStart} cycleId={reviewSelection?.cycleId} />
        )}
      </div>
    </div>
  );
}
