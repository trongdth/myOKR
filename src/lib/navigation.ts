export interface ObjectiveFocusTarget {
  cycleId: string;
  objectiveId: string;
}

/** Session-scoped deep-link target when clicking an objective on Day plan. */
let pendingObjectiveFocus: ObjectiveFocusTarget | null = null;

export function clearPendingObjectiveFocus(): void {
  pendingObjectiveFocus = null;
}

export function peekPendingObjectiveFocus(): ObjectiveFocusTarget | null {
  return pendingObjectiveFocus;
}

export function consumePendingObjectiveFocus(): ObjectiveFocusTarget | null {
  const target = pendingObjectiveFocus;
  pendingObjectiveFocus = null;
  return target;
}

export function requestObjectiveFocus(cycleId: string, objectiveId: string): void {
  pendingObjectiveFocus = { cycleId, objectiveId };
  window.dispatchEvent(new CustomEvent('myokr-objective-focus', { detail: pendingObjectiveFocus }));
  navigateToSection('objectives-progress');
}

/** Session-scoped target when Day plan's drift nudge sends the user to Habits
 *  (an empty plan has no Habits panel to point at). Habits consumes it once. */
let pendingHabitFocus: string | null = null;

export function consumePendingHabitFocus(): string | null {
  const habitId = pendingHabitFocus;
  pendingHabitFocus = null;
  return habitId;
}

export function requestHabitFocus(habitId: string): void {
  pendingHabitFocus = habitId;
  navigateToSection('habits');
}

/** App-wide section navigation: dispatches the event the shell (App.tsx)
 *  listens for. Lives in lib/ because any feature group (Plan, Focus, …)
 *  navigates to any section — it is not owned by the pomodoro group. */
export function navigateToSection(section: string) {
  if (section !== 'objectives-progress') {
    clearPendingObjectiveFocus();
  }
  if (section !== 'habits') {
    pendingHabitFocus = null;
  }
  window.dispatchEvent(new CustomEvent('myokr-navigate-to-section', { detail: section }));
}

export type SettingsTab = 'session-defaults' | 'sync';

/** Session-scoped active Settings tab — persists across section switches within
 *  one app session while starting every fresh launch on `session-defaults`
 *  (mirrors CommandKModal's session-scoped filter posture in design-system.md). */
let sessionSettingsTab: SettingsTab = 'session-defaults';

export function getSessionSettingsTab(): SettingsTab {
  return sessionSettingsTab;
}

export function setSessionSettingsTab(tab: SettingsTab): void {
  sessionSettingsTab = tab;
}

export function resolveSettingsTabTarget(rawSection: string | null | undefined): SettingsTab | null {
  if (!rawSection) return null;
  if (rawSection === 'sync' || rawSection === 'cloud sync' || rawSection === 'cloud-sync') {
    return 'sync';
  }
  if (rawSection === 'session-defaults') {
    return 'session-defaults';
  }
  return null;
}

export function requestSettingsTab(tab: SettingsTab): void {
  sessionSettingsTab = tab;
  window.dispatchEvent(new CustomEvent('myokr-settings-tab', { detail: tab }));
}

export type HelpTab = 'okr-guide' | 'about';

/** Session-scoped active Help tab — persists across section switches within
 *  one app session while starting every fresh launch on `okr-guide`. */
let sessionHelpTab: HelpTab = 'okr-guide';

export function getSessionHelpTab(): HelpTab {
  return sessionHelpTab;
}

export function setSessionHelpTab(tab: HelpTab): void {
  sessionHelpTab = tab;
}
