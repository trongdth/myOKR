import { useEffect, useMemo, useRef, useState } from 'react';
import { Target } from 'lucide-react';
import {
  loadKeyResults, loadObjectives, loadReviews,
  type KeyResult, type OKRCycle, type Objective, type WeeklyReview,
} from '../../../lib/okr-storage';
import { loadHabits, type Habit } from '../../../lib/habit-storage';
import { getLocalDateString, type DailyRecord, type PomodoroTask } from '../../../lib/pomodoro-storage';
import {
  buildEntitySeries, computeCyclePaceSnapshot, computeWhyRows, countUnlinkedSessionsLastWeek,
  getPaceStatus, getProjectedLanding, pickWorst,
  type PaceDataContext, type WorstEntity,
} from '../../../lib/pace';
import ObjectiveList, { type ObjectiveVM, type Selection } from './ObjectiveList';
import TrajectoryCard from './TrajectoryCard';
import WhyCard from './WhyCard';
import RollupCard from './RollupCard';
import { EmptyState } from '../../shared/EmptyState';
import {
  consumePendingObjectiveFocus,
  navigateToSection,
  peekPendingObjectiveFocus,
} from '../../../lib/navigation';
import '../../../styles/objectives-progress.css';

/**
 * The Objectives tab (R3): pace-marked objectives list + selection-driven
 * analytics column. Every status/pace figure here is derived at render time
 * (ADR-0020) — nothing is persisted. Scoped by a cycle-only picker
 * (ProgressApp owns the selected cycle); past cycles render identically with
 * the marker at 100% and no projection, an empty cycle lists objectives at
 * 0% with the marker in place.
 */
interface ObjectivesProgressTabProps {
  cycle: OKRCycle | null;
  tasks: PomodoroTask[];
  history: DailyRecord[];
  focusDurationMinutes: number;
  focusRequestSeq?: number;
}

/** Rank entities by projected landing and pick the worst — the one shape
 *  behind both the default selection (KRs) and the diagnostic callout
 *  (objectives). */
function worstOf(
  kind: 'kr' | 'objective',
  entries: { id: string; objectiveId: string; pct: number }[],
  markerPct: number,
  closed: boolean,
): WorstEntity | null {
  return pickWorst(entries.map(e => ({
    kind,
    id: e.id,
    objectiveId: e.objectiveId,
    progressPct: e.pct,
    landing: getProjectedLanding(e.pct, markerPct, closed),
  })));
}

export default function ObjectivesProgressTab({
  cycle,
  tasks,
  history,
  focusDurationMinutes,
  focusRequestSeq = 0,
}: ObjectivesProgressTabProps) {
  const [objectives, setObjectives] = useState<Objective[]>([]);
  const [keyResults, setKeyResults] = useState<KeyResult[]>([]);
  const [reviews, setReviews] = useState<WeeklyReview[]>([]);
  const [habits, setHabits] = useState<Habit[]>([]);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // The default (worst-off KR) selection keeps re-deriving as data loads
  // until the user picks a row themselves — otherwise a mid-load all-zero
  // snapshot would pin the selection to the first row.
  const [selectionTouched, setSelectionTouched] = useState(false);
  const prevCycleIdRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      Promise.all([loadObjectives(), loadKeyResults(), loadReviews(), loadHabits()])
        .then(([objs, krs, revs, habs]) => {
          if (!cancelled) {
            setObjectives(objs);
            setKeyResults(krs);
            setReviews(revs);
            setHabits(habs);
            setHasLoaded(true);
          }
        })
        .catch(() => {
          if (!cancelled) setHasLoaded(true);
        });
    };
    load();
    window.addEventListener('myokr-data-synced', load);
    return () => {
      cancelled = true;
      window.removeEventListener('myokr-data-synced', load);
    };
  }, []);

  const todayISO = getLocalDateString();

  const ctx: PaceDataContext = useMemo(() => ({
    tasks, history, habits, reviews, focusDurationMinutes,
  }), [tasks, history, habits, reviews, focusDurationMinutes]);

  const cycleObjectives = useMemo(
    () => objectives.filter(o => cycle && o.cycleId === cycle.id).sort((a, b) => a.order - b.order),
    [objectives, cycle],
  );
  const cycleKrs = useMemo(() => {
    const objOrder = new Map(cycleObjectives.map((o, idx) => [o.id, idx]));
    return keyResults
      .filter(kr => objOrder.has(kr.objectiveId))
      .sort((a, b) => {
        const oa = objOrder.get(a.objectiveId) ?? 0;
        const ob = objOrder.get(b.objectiveId) ?? 0;
        return oa !== ob ? oa - ob : a.order - b.order;
      });
  }, [keyResults, cycleObjectives]);

  // Reset only on genuine cycle switches (not initial null -> cycle hydration).
  useEffect(() => {
    const nextId = cycle?.id ?? null;
    if (prevCycleIdRef.current !== null && prevCycleIdRef.current !== nextId) {
      setSelected(null);
      setExpandedId(null);
      setSelectionTouched(false);
    }
    prevCycleIdRef.current = nextId;
  }, [cycle?.id]);

  // View models from the shared pace snapshot helper (single source of truth).
  const snapshot = useMemo(
    () => computeCyclePaceSnapshot(cycle, cycleObjectives, cycleKrs, ctx, todayISO),
    [cycle, cycleObjectives, cycleKrs, ctx, todayISO],
  );

  const { span, markerPct, closed, krPctById, rollupPct, krCount } = snapshot;
  const objectiveVMs: ObjectiveVM[] = useMemo(
    () => snapshot.objectives.map(o => ({
      id: o.id,
      title: o.title,
      krCount: o.krCount,
      pct: o.pct,
      status: o.paceStatus,
      zero: o.zero,
      krs: o.krs.map(kr => ({
        id: kr.id,
        objectiveId: kr.objectiveId,
        title: kr.title,
        value: kr.value,
        target: kr.target,
        pct: kr.pct,
        fill: kr.pct === 0
          ? 'zero'
          : (kr.paceStatus === 'behind_pace' || kr.paceStatus === 'at_risk' ? 'behind-pace' : 'on-pace'),
      })),
    })),
    [snapshot.objectives],
  );

  // Unified selection effect: honors any deep-link target from Day plan first
  // (once data is loaded and the target cycle matches), else picks the worst-off KR.
  useEffect(() => {
    if (!hasLoaded || !cycle) return;
    const pending = peekPendingObjectiveFocus();
    if (pending) {
      if (pending.cycleId !== cycle.id) return;
      consumePendingObjectiveFocus();
      const match = cycleObjectives.find(o => o.id === pending.objectiveId);
      if (match) {
        setSelected({ kind: 'objective', id: match.id });
        setExpandedId(match.id);
        setSelectionTouched(true);
        return;
      }
    }
    if (selectionTouched || !span || objectiveVMs.length === 0) return;
    const worst = worstOf('kr', cycleKrs.map(kr => ({
      id: kr.id,
      objectiveId: kr.objectiveId,
      pct: krPctById.get(kr.id) ?? 0,
    })), markerPct, closed);
    const fallback = cycleKrs[0];
    const chosen = worst ?? (fallback ? { id: fallback.id, objectiveId: fallback.objectiveId } : null);
    if (chosen) {
      setSelected({ kind: 'kr', id: chosen.id });
      setExpandedId(chosen.objectiveId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasLoaded, cycle?.id, cycleObjectives, selectionTouched, objectiveVMs, span, focusRequestSeq]);

  // Resolve the selection against current data (ids can vanish mid-session).
  // A KR selection also resolves its parent objective — the trajectory's
  // sub-line and the KR row both need it.
  const selKr = selected?.kind === 'kr' ? cycleKrs.find(kr => kr.id === selected.id) ?? null : null;
  const selObjective = (() => {
    if (selected?.kind === 'objective') return cycleObjectives.find(o => o.id === selected.id) ?? null;
    if (selKr) return cycleObjectives.find(o => o.id === selKr.objectiveId) ?? null;
    return null;
  })();

  const seriesEntity = (() => {
    if (selKr) return { kind: 'kr' as const, kr: selKr };
    if (selObjective) return { kind: 'objective' as const, krs: cycleKrs.filter(kr => kr.objectiveId === selObjective.id) };
    return null;
  })();
  const series = span && cycle && seriesEntity
    ? buildEntitySeries(seriesEntity, cycle, span, ctx, todayISO)
    : null;

  const selStatus = (() => {
    if (selKr) return getPaceStatus(krPctById.get(selKr.id) ?? 0, markerPct);
    if (selObjective) return objectiveVMs.find(o => o.id === selObjective.id)?.status ?? null;
    return null;
  })();

  // The card always rides with the selection; its label switches on the
  // selection's own status — "why it is behind" would be nonsense for
  // something that isn't. A closed cycle has nothing left to act on.
  const whyRows = span && cycle && seriesEntity && !closed
    ? computeWhyRows(seriesEntity, cycle, span, ctx, todayISO, closed)
    : null;
  const whyLabel = selStatus === 'behind_pace' || selStatus === 'at_risk'
    ? 'Why it is behind'
    : 'Pace check';
  const unlinkedNote = span ? countUnlinkedSessionsLastWeek(span, ctx, todayISO) : null;

  // Trajectory heading copy.
  const trajectoryTitle = selKr?.title ?? selObjective?.title ?? '';
  const trajectorySub = selKr
    ? `Selected key result · ${selObjective?.title ?? ''}`
    : selObjective
      ? `Rolled-up objective · ${selObjective.title}`
      : '';

  // The single diagnostic callout names the worst objective (lowest projected
  // landing); hidden when every objective is On pace or nothing has elapsed.
  const callout = useMemo(() => {
    if (!span || snapshot.objectives.length === 0) return null;
    const worst = pickWorst(snapshot.objectives.map(o => ({
      kind: 'objective' as const,
      id: o.id,
      objectiveId: o.id,
      progressPct: o.pct,
      landing: o.landing,
    })));
    if (!worst) return null;
    const vm = snapshot.objectives.find(o => o.id === worst.id);
    // Hidden when the worst objective is already Ahead/On pace — nothing
    // needs a diagnosis.
    if (!vm || vm.paceStatus === 'on_pace' || vm.paceStatus === 'ahead_of_pace') return null;
    return { title: vm.title, movedPct: vm.pct, landing: worst.landing };
  }, [span, snapshot.objectives]);

  const handleObjectiveActivate = (id: string) => {
    setSelectionTouched(true);
    setSelected({ kind: 'objective', id });
    setExpandedId(prev => (prev === id ? null : id));
  };
  const handleObjectiveArrow = (id: string, expand: boolean) => {
    setSelectionTouched(true);
    setExpandedId(prev => (expand ? id : prev === id ? null : prev));
  };
  const handleKrActivate = (objectiveId: string, krId: string) => {
    setSelectionTouched(true);
    setExpandedId(objectiveId);
    setSelected({ kind: 'kr', id: krId });
  };

  if (!cycle || cycleObjectives.length === 0) {
    return (
      <div className="obj-board obj-empty">
        <EmptyState
          icon={<Target size={28} />}
          title="No objectives in this cycle"
          message="Objectives and their key results are managed in the Plan group. Create them there to track them here with pace markers."
          actions={[{ label: 'Open Objectives', onClick: () => navigateToSection('objectives'), primary: true }]}
        />
      </div>
    );
  }

  return (
    <div className="obj-board">
      <section className="obj-left">
        <ObjectiveList
          objectives={objectiveVMs}
          marker={markerPct}
          expandedId={expandedId}
          selected={selected}
          onObjectiveActivate={handleObjectiveActivate}
          onObjectiveArrow={handleObjectiveArrow}
          onKrActivate={handleKrActivate}
        />
        {callout && (
          <div className="obj-callout" role="status">
            <span className="obj-callout-dot" />
            <span className="obj-callout-text">
              {callout.movedPct === 0
                ? `${callout.title} has not moved in ${markerPct}% of the cycle.`
                : `${callout.title} has moved ${callout.movedPct}% in ${markerPct}% of the cycle. At this rate it lands at ${callout.landing}%.`}
            </span>
          </div>
        )}
      </section>
      <aside className="obj-right">
        {series && span && (
          <TrajectoryCard
            title={trajectoryTitle}
            subtitle={trajectorySub}
            series={series}
            span={span}
            marker={markerPct}
            cycleClosed={closed}
          />
        )}
        {whyRows && (
          <WhyCard
            label={whyLabel}
            rows={whyRows}
            note={unlinkedNote
              ? `${unlinkedNote} of last week's sessions were unlinked. Linking them would close most of this gap.`
              : null}
          />
        )}
        <RollupCard pct={rollupPct} objectiveCount={objectiveVMs.length} krCount={krCount} marker={markerPct} />
      </aside>
    </div>
  );
}
