import { useState, useEffect, type ReactNode } from 'react';
import { Asterisk } from 'lucide-react';
import { navigateToSection } from '../../lib/navigation';
import { useSession } from '../session/SessionProvider';
import { loadHabits, buildHabitWeekMatrix, getMondayOf, type Habit } from '../../lib/habit-storage';
import { getLocalDateString } from '../../lib/pomodoro-storage';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Today's date, day-first: "{Weekday}, {D} {Mon-short}" → "Sunday, 24 May".
 * Built from arrays so it is locale/ICU-independent and deterministic across baselines.
 */
export function formatTodayDayFirst(now: Date = new Date()): string {
  return `${WEEKDAYS[now.getDay()]}, ${now.getDate()} ${MONTHS_SHORT[now.getMonth()]}`;
}

/**
 * Focus-group header: opens directly with today's date H1 (zero eyebrow kicker)
 * plus tab-contextual right controls ("Plan day" on Day plan; Week/Month + New habit
 * on Habits; clean empty right side on Session).
 */
export function FocusHeader({
  onPlanDay,
  showPlanDay,
  rightSlot,
}: {
  onPlanDay: () => void;
  showPlanDay?: boolean;
  rightSlot?: ReactNode;
}) {
  return (
    <div className="tasks-view-header focus-header">
      <div className="tasks-header-left">
        <h1 className="focus-header-title plan-header-title">{formatTodayDayFirst()}</h1>
      </div>
      <div className="tasks-header-right">
        {showPlanDay && (
          <button
            type="button"
            onClick={onPlanDay}
            className="focus-plan-day-btn"
            title="Preview and commit today's plan"
          >
            <Asterisk size={14} />
            <span>Plan day</span>
          </button>
        )}
        {rightSlot}
      </div>
    </div>
  );
}

export type FocusTab = 'day-plan' | 'session' | 'habits';

interface FocusTabStripProps {
  active: FocusTab;
  cycleLabel: string | null;
}

function SessionLiveBadge() {
  const { isRunning } = useSession();
  if (!isRunning) return null;
  return (
    <span className="plan-tab-count focus-tab-live">
      <span className="focus-live-dot" aria-hidden="true" />
      live
    </span>
  );
}

function HabitsBadge() {
  const [habits, setHabits] = useState<Habit[]>([]);
  useEffect(() => {
    const load = () => { loadHabits().then(setHabits).catch(() => {}); };
    load();
    window.addEventListener('myokr-data-synced', load);
    return () => window.removeEventListener('myokr-data-synced', load);
  }, []);
  if (habits.length === 0) return null;
  const today = getLocalDateString();
  const weekStart = getLocalDateString(getMondayOf(new Date()));
  const matrix = buildHabitWeekMatrix(habits, weekStart, today);
  return <span className="plan-tab-count focus-tab-habits">{matrix.completed}/{matrix.scheduled}</span>;
}

export default function FocusTabStrip({ active, cycleLabel }: FocusTabStripProps) {
  return (
    <div className="plan-tab-strip focus-tabs">
      <div className="plan-tabs">
        <button
          type="button"
          className={`plan-tab${active === 'day-plan' ? ' active' : ''}`}
          onClick={() => navigateToSection('day-plan')}
        >
          <span>Day plan</span>
        </button>
        <button
          type="button"
          className={`plan-tab${active === 'session' ? ' active' : ''}`}
          onClick={() => navigateToSection('session')}
        >
          <span>Session</span>
          <SessionLiveBadge />
        </button>
        <button
          type="button"
          className={`plan-tab${active === 'habits' ? ' active' : ''}`}
          onClick={() => navigateToSection('habits')}
        >
          <span>Habits</span>
          <HabitsBadge />
        </button>
      </div>
      {cycleLabel && <span className="plan-cycle-week">{cycleLabel}</span>}
    </div>
  );
}
