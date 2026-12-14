import { useState, useEffect, useCallback } from 'react';
import { Plus } from 'lucide-react';
import DayPlanBody from './DayPlanBody';
import SessionView from './focus/SessionView';
import HabitsApp from './HabitsApp';
import FocusTabStrip, { FocusHeader, type FocusTab } from './focus/FocusTabStrip';
import PlanDayModal from './focus/PlanDayModal';
import { cycleWeekLabel } from './pomodoro/PlanTabStrip';
import { loadCycles, loadObjectives, type OKRCycle } from '../lib/okr-storage';
import { resolveTodayCycle } from '../lib/month-cycle';
import { getLocalDateString } from '../lib/pomodoro-storage';
import { saveTodayPlan, type TodayPlan } from '../lib/today-focus';
import { useDayRollover } from '../hooks/useDayRollover';
import '../styles/focus.css';

interface FocusAppProps {
  tab: FocusTab;
  /** Task staged by "Start focus" from the Day plan — consumed by the Session tab. */
  requestedTaskId?: string | null;
  onRequestedTaskConsumed?: () => void;
  onStartTask: (taskId: string) => void;
  onGoToTasks: () => void;
}

export default function FocusApp({ tab, requestedTaskId, onRequestedTaskConsumed, onStartTask, onGoToTasks }: FocusAppProps) {
  const [planModalOpen, setPlanModalOpen] = useState(false);
  const [acceptSignal, setAcceptSignal] = useState(0);
  const [activeCycle, setActiveCycle] = useState<OKRCycle | null>(null);
  const [habitsView, setHabitsView] = useState<'week' | 'month'>('week');
  const [habitsAddOpen, setHabitsAddOpen] = useState(false);

  // The cycle that holds today's week: it changes with the data and, in the last days of a month, with
  // the day, so the label also follows local midnight.
  const loadActiveCycle = useCallback(() => {
    Promise.all([loadCycles(), loadObjectives()])
      .then(([cycles, objectives]) => {
        const next = resolveTodayCycle(cycles, objectives, getLocalDateString());
        // Every focus and visibility event comes here: the same cycle again is not a new state.
        setActiveCycle(prev => (prev && next && prev.id === next.id && prev.name === next.name && prev.month === next.month && prev.year === next.year ? prev : next));
      })
      .catch(() => setActiveCycle(null));
  }, []);
  useEffect(() => {
    loadActiveCycle();
    window.addEventListener('myokr-data-synced', loadActiveCycle);
    return () => window.removeEventListener('myokr-data-synced', loadActiveCycle);
  }, [loadActiveCycle]);
  useDayRollover(loadActiveCycle);

  const handlePlanDay = () => setPlanModalOpen(true);

  const handleAcceptPlan = (plan: TodayPlan) => {
    saveTodayPlan(plan);
    setAcceptSignal(n => n + 1);
    setPlanModalOpen(false);
  };

  const habitsHeaderControls = tab === 'habits' ? (
    <div className="focus-habits-controls">
      <div className="habits-view-toggle" role="group" aria-label="Habits view">
        <button
          type="button"
          className={`habits-view-btn${habitsView === 'week' ? ' active' : ''}`}
          onClick={() => setHabitsView('week')}
        >
          Week
        </button>
        <button
          type="button"
          className={`habits-view-btn${habitsView === 'month' ? ' active' : ''}`}
          onClick={() => setHabitsView('month')}
        >
          Month
        </button>
      </div>
      <button
        type="button"
        className="btn habits-new-btn"
        onClick={() => setHabitsAddOpen(s => !s)}
      >
        <Plus size={14} strokeWidth={2.5} /> New habit
      </button>
    </div>
  ) : null;

  return (
    <div className={`pomodoro-container focus-shell${tab === 'session' ? ' focus-shell--session' : ''}`}>
      <div className="focus-shell-inner">
        <FocusHeader
          onPlanDay={handlePlanDay}
          showPlanDay={tab === 'day-plan'}
          rightSlot={habitsHeaderControls}
        />
        <FocusTabStrip active={tab} cycleLabel={cycleWeekLabel(activeCycle)} />
        {tab === 'day-plan' && (
          <DayPlanBody
            acceptSignal={acceptSignal}
            onStartTask={onStartTask}
            onGoToTasks={onGoToTasks}
          />
        )}
        {tab === 'session' && (
          <SessionView requestedTaskId={requestedTaskId} onRequestedTaskConsumed={onRequestedTaskConsumed} />
        )}
        {tab === 'habits' && (
          <HabitsApp
            embedded
            view={habitsView}
            onViewChange={setHabitsView}
            showAddForm={habitsAddOpen}
            onShowAddFormChange={setHabitsAddOpen}
          />
        )}
        {planModalOpen && (
          <PlanDayModal
            onClose={() => setPlanModalOpen(false)}
            onAccept={handleAcceptPlan}
            onGoToTasks={() => {
              setPlanModalOpen(false);
              onGoToTasks();
            }}
          />
        )}
      </div>
    </div>
  );
}
