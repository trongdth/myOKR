import { useState, useEffect, useRef } from 'react';
import { Plus, TrendingUp } from 'lucide-react';
import '../styles/habits.css';
import {
  loadHabits,
  addHabit,
  setHabitTick,
  setHabitStatus,
  buildHabitAnalytics,
  type Habit,
  type HabitStatus,
} from '../lib/habit-storage';
import { loadKeyResults, getEffectiveCurrentValue, loadObjectives, loadCycles } from '../lib/okr-storage';
import { updateAutomergeDoc } from '../lib/automerge-storage';
import { consumePendingHabitFocus } from '../lib/navigation';
import { preferredScrollBehavior } from '../lib/a11y';
import { generateId, getLocalDateString, loadTasks, loadSettings } from '../lib/pomodoro-storage';
import ConfirmModal from './ConfirmModal';
import LoadingState from './shared/LoadingState';
import HabitMatrix from './habits/HabitMatrix';
import SuggestedHabits from './habits/SuggestedHabits';
import HabitAnalytics from './habits/HabitAnalytics';

interface HabitsAppProps {
  embedded?: boolean;
  view?: 'week' | 'month';
  onViewChange?: (view: 'week' | 'month') => void;
  showAddForm?: boolean;
  onShowAddFormChange?: (open: boolean) => void;
}

export default function HabitsApp({
  embedded = false,
  view: controlledView,
  onViewChange,
  showAddForm: controlledShowAddForm,
  onShowAddFormChange,
}: HabitsAppProps = {}) {
  const [isLoading, setIsLoading] = useState(true);
  const [habits, setHabits] = useState<Habit[]>([]);
  const [localView, setLocalView] = useState<'week' | 'month'>('week');
  const [localShowAddForm, setLocalShowAddForm] = useState(false);
  const view = controlledView ?? localView;
  const setView = onViewChange ?? setLocalView;
  const showAddForm = controlledShowAddForm ?? localShowAddForm;
  const setShowAddForm = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(showAddForm) : next;
    if (onShowAddFormChange) onShowAddFormChange(resolved);
    else setLocalShowAddForm(resolved);
  };
  const [newHabitName, setNewHabitName] = useState('');
  const addInputRef = useRef<HTMLInputElement>(null);
  const [confirmDelete, setConfirmDelete] = useState<{
    habitId: string;
    title: string;
    message: string;
    onConfirm: () => Promise<void>;
  } | null>(null);

  // Load habits
  useEffect(() => {
    async function init() {
      setHabits(await loadHabits());
      setIsLoading(false);
    }
    init();
  }, []);

  // Day plan's Show habit sent us here (an empty plan has no Habits panel):
  // point at that habit's row and focus its today cell, ready to tick.
  const [highlightHabitId, setHighlightHabitId] = useState<string | null>(null);
  useEffect(() => {
    if (isLoading) return;
    const habitId = consumePendingHabitFocus();
    if (!habitId) return;
    setHighlightHabitId(habitId);
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`.habit-row[data-habit-id="${CSS.escape(habitId)}"]`);
      row?.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
      const target = row?.querySelector<HTMLElement>('.habit-cell.today') ?? row?.querySelector<HTMLElement>('button');
      target?.focus({ preventScroll: true });
    });
    const t = setTimeout(() => setHighlightHabitId(null), 5000);
    return () => clearTimeout(t);
  }, [isLoading]);

  // Listen to background sync and reload data dynamically
  useEffect(() => {
    async function reloadData() {
      setHabits(await loadHabits());
    }

    const handleSync = () => {
      reloadData();
    };

    window.addEventListener('myokr-data-synced', handleSync);
    return () => window.removeEventListener('myokr-data-synced', handleSync);
  }, []);

  const todayStr = getLocalDateString();

  // Rule 3: the view updates first and the in-place write (rule 11: never
  // `d.habits = [...]` from this view's array) runs without blocking it; the
  // stored list then replaces the optimistic one.
  const persistHabits = (write: Promise<Habit[]>) => {
    write
      .then(stored => {
        setHabits(stored);
        window.dispatchEvent(new CustomEvent('myokr-data-synced'));
      })
      .catch(err => {
        console.error('Failed to save habits:', err);
      });
  };

  const createHabit = (name: string) => {
    const newHabit: Habit = {
      id: generateId(),
      name,
      status: 'want_to_form',
      ticks: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    setHabits(prev => [...prev, newHabit]);
    persistHabits(addHabit(newHabit));
  };

  const handleAddHabit = () => {
    const name = newHabitName.trim();
    if (!name) return;
    createHabit(name);
    setNewHabitName('');
    setShowAddForm(false);
  };

  const handleToggleView = (next: 'week' | 'month') => {
    setView(next);
  };

  // The click decides the target state from what the user sees, then sets it
  // idempotently in place (rule 11).
  const handleToggleTick = (habitId: string, dateStr: string) => {
    const habit = habits.find(h => h.id === habitId);
    if (!habit) return;
    const ticked = !habit.ticks.includes(dateStr);
    setHabits(prev => prev.map(h => (h.id === habitId
      ? {
        ...h,
        ticks: ticked ? [...h.ticks, dateStr].sort() : h.ticks.filter(t => t !== dateStr),
        updatedAt: new Date().toISOString(),
      }
      : h)));
    persistHabits(setHabitTick(habitId, dateStr, ticked));
  };

  const handleUpdateStatus = (habitId: string, status: HabitStatus) => {
    setHabits(prev => prev.map(h => (h.id === habitId
      ? { ...h, status, updatedAt: new Date().toISOString() }
      : h)));
    persistHabits(setHabitStatus(habitId, status));
  };

  const handleDeleteHabit = async (habitId: string) => {
    const krs = await loadKeyResults();
    const linkedKRs = krs.filter(kr => kr.habitId === habitId);

    const performDelete = async () => {
      const tasks = await loadTasks();
      const settings = await loadSettings();
      const objectives = await loadObjectives();
      const cycles = await loadCycles();

      const computedValuesMap: Record<string, number> = {};
      linkedKRs.forEach(kr => {
        computedValuesMap[kr.id] = getEffectiveCurrentValue(
          kr,
          tasks,
          settings?.focusDuration || 25,
          habits,
          objectives,
          cycles
        );
      });

      await updateAutomergeDoc('Delete habit', (d) => {
        if (d.keyResults) {
          d.keyResults.forEach(kr => {
            if (kr.habitId === habitId) {
              kr.completionMode = 'manual';
              kr.currentValue = computedValuesMap[kr.id] || 0;
              delete kr.habitId;
            }
          });
        }

        if (d.habits) {
          const idx = d.habits.findIndex(h => h.id === habitId);
          if (idx !== -1) {
            d.habits.splice(idx, 1);
          }
        }
      });
      setHabits(await loadHabits());
      window.dispatchEvent(new CustomEvent('myokr-data-synced'));
    };

    if (linkedKRs.length > 0) {
      setConfirmDelete({
        habitId,
        title: 'Delete Linked Habit?',
        message: `The habit "${habits.find(h => h.id === habitId)?.name}" is currently linked to the Key Result: "${linkedKRs[0].title}". If you delete it, the Key Result will fall back to Manual completion mode and preserve its current count of ${linkedKRs[0].currentValue}.`,
        onConfirm: performDelete
      });
    } else {
      setConfirmDelete({
        habitId,
        title: 'Delete Habit?',
        message: 'Are you sure you want to delete this habit? This action cannot be undone.',
        onConfirm: performDelete
      });
    }
  };

  useEffect(() => {
    if (showAddForm) addInputRef.current?.focus();
  }, [showAddForm]);

  if (isLoading) {
    return <LoadingState className="habits-container" />;
  }

  const analytics = buildHabitAnalytics(habits, todayStr);

  return (
    <div className="habits-container">
      {!embedded && (
        <div className="habits-header">
          <div className="habits-header-left">
            <h2 className="habits-title"><TrendingUp size={18} className="icon-inline" /> Habits</h2>
            <div className="habits-view-toggle" role="group" aria-label="Habits view">
              <button
                type="button"
                className={`habits-view-btn${view === 'week' ? ' active' : ''}`}
                onClick={() => handleToggleView('week')}
              >
                Week
              </button>
              <button
                type="button"
                className={`habits-view-btn${view === 'month' ? ' active' : ''}`}
                onClick={() => handleToggleView('month')}
              >
                Month
              </button>
            </div>
          </div>
          <div className="habits-header-right">
            <button type="button" className="btn habits-new-btn" onClick={() => setShowAddForm(s => !s)}>
              <Plus size={14} strokeWidth={2.5} /> New habit
            </button>
          </div>
        </div>
      )}

      {showAddForm && (
        <div className="add-habit-card">
          <input
            ref={addInputRef}
            type="text"
            className="add-habit-input"
            placeholder="I want to form a habit to..."
            value={newHabitName}
            onChange={e => setNewHabitName(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && handleAddHabit()}
          />
          <button className="btn add-habit-btn" onClick={handleAddHabit}>
            Add Habit
          </button>
        </div>
      )}

      <HabitMatrix
        habits={habits}
        view={view}
        todayStr={todayStr}
        onToggleTick={handleToggleTick}
        onUpdateStatus={handleUpdateStatus}
        onDelete={handleDeleteHabit}
        highlightHabitId={highlightHabitId}
      />

      <div className="habits-bottom-grid">
        <SuggestedHabits existingNames={habits.map(h => h.name)} onAdd={createHabit} />
        <HabitAnalytics analytics={analytics} />
      </div>

      <ConfirmModal
        isOpen={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        onConfirm={confirmDelete ? confirmDelete.onConfirm : () => Promise.resolve()}
        title={confirmDelete ? confirmDelete.title : ''}
        message={confirmDelete ? confirmDelete.message : ''}
      />
    </div>
  );
}
