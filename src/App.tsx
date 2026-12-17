import { useState, useEffect, lazy, Suspense, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { DROPBOX_KEYS, loadCredentials, clearCredentials } from './lib/credential-store';
import { tauriCredentialStore } from './lib/tauri-credential-adapter';
import './styles/global.css';
import './styles/app.css';
import PomodoroApp from './components/PomodoroApp';
import FocusApp from './components/FocusApp';
import ProgressApp from './components/ProgressApp';
import SessionWidget from './components/session/SessionWidget';
import { ErrorBoundary } from './components/ErrorBoundary';
import { loadWalkthroughState, saveWalkthroughState, shouldShowWalkthrough, type WalkthroughState } from './lib/okr-storage';
import { flushAutomergeQueue } from './lib/automerge-storage';
import {
  MCP_ALLOW_DELETE_KEY,
  MCP_BRIDGE_ENABLED_KEY,
  ensureMcpBridgeHandler,
} from './lib/mcp-write-handler';
import { resolveSettingsTabTarget, requestSettingsTab, clearPendingObjectiveFocus } from './lib/navigation';
import { Target, BarChart2, Settings as SettingsIcon, ChevronRight, ChevronDown, HelpCircle, Clock } from 'lucide-react';
import { LogoMark } from './components/shared/LogoMark';

const OKRApp = lazy(() => import('./components/OKRApp'));
const SettingsApp = lazy(() => import('./components/SettingsApp'));
const HelpApp = lazy(() => import('./components/HelpApp'));
const Walkthrough = lazy(() => import('./components/Walkthrough'));

export type Section =
  | 'day-plan'
  | 'session'
  | 'habits'
  | 'tasks'
  | 'objectives'
  | 'done'
  | 'analytics'
  | 'objectives-progress'
  | 'weekly-review'
  | 'settings'
  | 'help';

export function migrateSection(legacy: string | null): Section {
  if (!legacy) return 'day-plan';
  switch (legacy) {
    case 'today': return 'day-plan';
    case 'pomodoro-timer': return 'session';
    case 'habits': return 'habits';
    case 'pomodoro-tasks': return 'tasks';
    case 'okrs': return 'objectives';
    case 'pomodoro-analytics': return 'analytics';
    case 'review': return 'weekly-review';
    case 'sync': return 'settings';
    case 'cloud sync': return 'settings';
    case 'session-defaults': return 'settings';
    case 'settings': return 'settings';
    case 'help': return 'help';
    default:
      if (['day-plan', 'session', 'habits', 'tasks', 'objectives', 'done', 'analytics', 'objectives-progress', 'weekly-review', 'settings', 'help'].includes(legacy)) {
        return legacy as Section;
      }
      return 'day-plan';
  }
}

export interface NavSubItem {
  id: Section;
  label: string;
}

export interface NavGroup {
  id: string;
  label: string;
  icon: React.ReactNode;
  defaultTab: Section;
  items: NavSubItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    id: 'focus',
    label: 'Focus',
    icon: <Clock size={18} />,
    defaultTab: 'day-plan',
    items: [
      { id: 'day-plan', label: 'Day plan' },
      { id: 'session', label: 'Session' },
      { id: 'habits', label: 'Habits' },
    ],
  },
  {
    id: 'plan',
    label: 'Plan',
    icon: <Target size={18} />,
    defaultTab: 'tasks',
    items: [
      { id: 'tasks', label: 'Tasks' },
      { id: 'objectives', label: 'Objectives' },
      { id: 'done', label: 'Done' },
    ],
  },
  {
    id: 'progress',
    label: 'Progress',
    icon: <BarChart2 size={18} />,
    defaultTab: 'analytics',
    items: [
      { id: 'analytics', label: 'Focus analytics' },
      { id: 'objectives-progress', label: 'Objectives' },
      { id: 'weekly-review', label: 'Weekly review' },
    ],
  },
];

export default function App() {
  const [activeSection, setActiveSection] = useState<Section>(() => {
    const stored = localStorage.getItem('myokr_active_section');
    return migrateSection(stored);
  });
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [showWalkthrough, setShowWalkthrough] = useState(false);
  const [walkthroughMode, setWalkthroughMode] = useState<'onboarding' | 'relaunch'>('onboarding');
  const [requestedTaskId, setRequestedTaskId] = useState<string | null>(null);
  const [todayKey, setTodayKey] = useState(0);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({
    focus: false,
    plan: true,
    progress: true,
  });
  // Credentials live in the OS keychain (ticket 28); the connection state is
  // resolved asynchronously from the secure store.
  const [isSyncConnected, setIsSyncConnected] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      const creds = await loadCredentials(tauriCredentialStore, DROPBOX_KEYS);
      if (!cancelled) {
        setIsSyncConnected(!!(creds.dropbox_client_id && creds.dropbox_refresh_token));
      }
    };
    void refresh();
    const handleStatusChange = () => {
      void refresh();
    };
    window.addEventListener('myokr-sync-status-changed', handleStatusChange);
    return () => {
      cancelled = true;
      window.removeEventListener('myokr-sync-status-changed', handleStatusChange);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const disposers: Array<() => void> = [];
    const registerFlushListener = (eventName: string, command: string, resetAfter: boolean) => {
      let inFlight = false;
      let disposed = false;
      let unlistenFn: (() => void) | null = null;
      disposers.push(() => {
        if (disposed) return;
        disposed = true;
        if (unlistenFn) {
          const fn = unlistenFn;
          unlistenFn = null;
          fn();
        }
      });

      const promise = listen(eventName, async () => {
        if (inFlight) return;
        inFlight = true;
        try {
          await flushAutomergeQueue(5000);
        } catch (err) {
          console.error(`Failed to flush Automerge queue on ${eventName}:`, err);
        } finally {
          if (!cancelled) {
            invoke(command).catch(console.error);
          }
          if (resetAfter) {
            inFlight = false;
          }
        }
      });
      promise.then((fn) => {
        if (cancelled || disposed) {
          fn();
        } else {
          unlistenFn = fn;
        }
      }).catch(console.error);
    };

    registerFlushListener('window-close-requested', 'hide_window', true);
    registerFlushListener('app-quit-requested', 'quit_app', false);

    const cleanup = () => {
      cancelled = true;
      for (const dispose of disposers) dispose();
      disposers.length = 0;
    };

    if (import.meta.env.DEV) {
      window.__cleanupCloseHandler = cleanup;
    }

    return cleanup;
  }, []);

  useEffect(() => {
    void ensureMcpBridgeHandler();
    try {
      if (localStorage.getItem(MCP_BRIDGE_ENABLED_KEY) === 'true') {
        const deleteEnabled = localStorage.getItem(MCP_ALLOW_DELETE_KEY) === 'true';
        void invoke('mcp_bridge_start', { deleteEnabled }).catch((err) => {
          console.warn('[mcp-bridge] Failed to auto-start bridge:', err);
        });
      }
    } catch {
      // localStorage may be restricted in non-persistent preview contexts
    }
  }, []);

  useEffect(() => {
    loadWalkthroughState().then((state: WalkthroughState) => {
      if (shouldShowWalkthrough(state)) {
        setWalkthroughMode('onboarding');
        setShowWalkthrough(true);
      }
    });
  }, []);

  useEffect(() => {
    const handleNavigate = (e: Event) => {
      const raw = (e as CustomEvent).detail;
      const targetSettingsTab = resolveSettingsTabTarget(typeof raw === 'string' ? raw : null);
      if (targetSettingsTab) {
        requestSettingsTab(targetSettingsTab);
      }
      const section = migrateSection(raw);
      if (section) {
        handleNavClick(section);
      }
    };
    window.addEventListener('myokr-navigate-to-section', handleNavigate);
    return () => window.removeEventListener('myokr-navigate-to-section', handleNavigate);
  }, []);

  useEffect(() => {
    if (!isSyncConnected) return;

    const handleSyncError = (e: any) => {
      console.error(e);
      if (e?.status === 401) {
        // Token rejected — clear it from the keychain (mirrors mobile's
        // delete-on-401).
        void clearCredentials(tauriCredentialStore, DROPBOX_KEYS).catch(console.error);
        window.dispatchEvent(new CustomEvent('myokr-sync-status-changed'));
      }
    };

    const performSync = async () => {
      const creds = await loadCredentials(tauriCredentialStore, DROPBOX_KEYS);
      if (!creds.dropbox_client_id || !creds.dropbox_refresh_token) return;
      import('./lib/dropbox-service').then(({ syncWithDropbox }) => {
        syncWithDropbox(creds.dropbox_client_id!, creds.dropbox_refresh_token!).then(() => {
          const now = new Date().toLocaleString();
          try {
            localStorage.setItem('last_sync_time', now);
          } catch {
            // Non-fatal pref write (rule 8): the synced data must still reach the views.
          }
          window.dispatchEvent(new CustomEvent('myokr-data-synced'));
        }).catch(handleSyncError);
      }).catch(handleSyncError);
    };

    const timeoutId = setTimeout(performSync, 5000);
    const intervalId = window.setInterval(performSync, 15 * 60 * 1000);

    return () => {
      clearTimeout(timeoutId);
      clearInterval(intervalId);
    };
  }, [isSyncConnected]);

  // The tour is a modal: when it closes, focus falls to the page body. The Day plan's
  // First-Win setup listens for this and takes focus into its first field. Dispatched
  // from an effect, so the modal is already gone from the DOM when the setup reacts.
  const tourWasOpenRef = useRef(false);
  useEffect(() => {
    if (tourWasOpenRef.current && !showWalkthrough) {
      window.dispatchEvent(new CustomEvent('myokr-walkthrough-closed'));
    }
    tourWasOpenRef.current = showWalkthrough;
  }, [showWalkthrough]);

  const handleWalkthroughComplete = () => {
    // Rule 3: close first, persist after. A seen tour never comes back by itself.
    setShowWalkthrough(false);
    const seen: WalkthroughState = 'seen';
    saveWalkthroughState(seen).catch(console.error);
  };

  const handleLaunchTour = () => {
    setWalkthroughMode('relaunch');
    setShowWalkthrough(true);
  };

  const handleWalkthroughDismiss = () => {
    setShowWalkthrough(false);
  };

  const handleNavClick = (id: Section) => {
    setActiveSection(id);
    localStorage.setItem('myokr_active_section', id);
    setSidebarOpen(false);
    if (id !== 'session') setRequestedTaskId(null);
    if (id !== 'objectives-progress') clearPendingObjectiveFocus();
    if (id === 'day-plan') setTodayKey(k => k + 1);

    const parentGroup = NAV_GROUPS.find(g => g.items.some(item => item.id === id));
    if (parentGroup) {
      setCollapsedGroups(prev => ({ ...prev, [parentGroup.id]: false }));
    }
  };

  const toggleGroup = (groupId: string, defaultTab: Section, isGroupActive: boolean) => {
    setCollapsedGroups(prev => {
      const willBeCollapsed = !prev[groupId];
      if (!willBeCollapsed && !isGroupActive) {
        handleNavClick(defaultTab);
      }
      return { ...prev, [groupId]: willBeCollapsed };
    });
  };

  const handleStartFromToday = (taskId: string) => {
    setRequestedTaskId(taskId);
    setActiveSection('session');
    localStorage.setItem('myokr_active_section', 'session');
    setSidebarOpen(false);
  };

  return (
    <>
    <div className="app-layout">
      {/* Mobile overlay backdrop */}
      {sidebarOpen && (
        <div
          className="sidebar-overlay"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Sidebar */}
      <aside className={`app-sidebar${sidebarOpen ? ' sidebar-open' : ''}`}>
        <div className="app-sidebar-logo">
          <span className="app-sidebar-logo-icon"><LogoMark size={24} /></span>
          <span className="app-sidebar-logo-text">myOKR</span>
        </div>
        <nav className="app-sidebar-nav">
          {NAV_GROUPS.map(g => {
            const isGroupActive = g.items.some(item => item.id === activeSection);
            const isExpanded = !collapsedGroups[g.id];

            return (
              <div key={g.id} className={`nav-group${isGroupActive ? ' has-active' : ''}`}>
                <button
                  type="button"
                  className={`sidebar-nav-header${isGroupActive ? ' active' : ''}`}
                  title={g.label}
                  onClick={() => toggleGroup(g.id, g.defaultTab, isGroupActive)}
                >
                  <span className="sidebar-nav-icon">{g.icon}</span>
                  <span className="sidebar-nav-label">{g.label}</span>
                  <span className="group-chevron">
                    {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </span>
                </button>
                {isExpanded && (
                  <div className="nav-group-items">
                    {g.items.map(item => (
                      <button
                        key={item.id}
                        type="button"
                        title={item.label}
                        className={`sidebar-nav-item sub-item${activeSection === item.id ? ' active' : ''}`}
                        onClick={() => handleNavClick(item.id)}
                      >
                        <span className="sidebar-nav-label">{item.label}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        <div className="sidebar-bottom-section">
          <button
            type="button"
            className={`sidebar-nav-item bottom-item${activeSection === 'settings' ? ' active' : ''}`}
            title="Settings"
            onClick={() => handleNavClick('settings')}
          >
            <span className="sidebar-nav-icon"><SettingsIcon size={18} /></span>
            <span className="sidebar-nav-label">Settings</span>
            <span className={`sync-status-dot ${isSyncConnected ? 'connected' : 'disconnected'}`} title={isSyncConnected ? 'Sync connected' : 'Not connected'} />
          </button>

          <button
            type="button"
            className={`sidebar-nav-item bottom-item help-item${activeSection === 'help' ? ' active' : ''}`}
            title="Help & tour"
            onClick={() => handleNavClick('help')}
          >
            <span className="sidebar-nav-icon"><HelpCircle size={18} /></span>
            <span className="sidebar-nav-label">Help & tour</span>
          </button>

          <div className="sidebar-version-tag">v{__APP_VERSION__}</div>
        </div>
      </aside>

      {/* Main content */}
      <main className="app-main">
        {/* Mobile top bar with hamburger */}
        <div className="mobile-topbar">
          <button
            className="hamburger-btn"
            onClick={() => setSidebarOpen(v => !v)}
            aria-label="Toggle navigation"
            aria-expanded={sidebarOpen}
          >
            <span className="hamburger-line" />
            <span className="hamburger-line" />
            <span className="hamburger-line" />
          </button>
          <span className="mobile-topbar-logo"><LogoMark size={20} /> <strong>myOKR</strong></span>
        </div>

        {['tasks', 'done'].includes(activeSection) && (
          <ErrorBoundary mode="section">
            <PomodoroApp
              tab={activeSection === 'tasks' ? 'tasks' : 'done'}
            />
          </ErrorBoundary>
        )}
        {(activeSection === 'analytics' || activeSection === 'objectives-progress' || activeSection === 'weekly-review') && (
          <ErrorBoundary mode="section">
            <ProgressApp
              tab={activeSection}
            />
          </ErrorBoundary>
        )}
        {(activeSection === 'day-plan' || activeSection === 'session' || activeSection === 'habits') && (
          <ErrorBoundary mode="section">
            <FocusApp
              key={`focus-${activeSection}${activeSection === 'day-plan' ? `-${todayKey}` : ''}`}
              tab={activeSection}
              requestedTaskId={requestedTaskId}
              onRequestedTaskConsumed={() => setRequestedTaskId(null)}
              onStartTask={handleStartFromToday}
              onGoToTasks={() => handleNavClick('tasks')}
            />
          </ErrorBoundary>
        )}
        <Suspense fallback={<div className="loading-fallback" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100%', color: 'var(--text-secondary)' }}>Loading...</div>}>
          {activeSection === 'objectives' && (
            <ErrorBoundary mode="section"><OKRApp key="okrs" /></ErrorBoundary>
          )}
          {activeSection === 'settings' && (
            <ErrorBoundary mode="section"><SettingsApp key="settings" /></ErrorBoundary>
          )}
          {activeSection === 'help' && (
            <ErrorBoundary mode="section"><HelpApp key="help" onLaunchTour={handleLaunchTour} /></ErrorBoundary>
          )}
        </Suspense>
      </main>
    </div>
    <SessionWidget activeSection={activeSection} onOpen={() => setActiveSection('session')} />
    {showWalkthrough && (
      <Suspense fallback={null}>
        <Walkthrough
          onComplete={handleWalkthroughComplete}
          onDismiss={handleWalkthroughDismiss}
          relaunchMode={walkthroughMode === 'relaunch'}
        />
      </Suspense>
    )}
    </>
  );
}
