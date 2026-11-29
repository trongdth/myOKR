import type { HelpTab } from '../../lib/navigation';

interface HelpHeaderProps {
  active: HelpTab;
}

/**
 * Help & tour header — mirrors FocusHeader / PlanHeader / ProgressHeader / SettingsHeader:
 * mono "HELP & TOUR" eyebrow above the active tab's dynamic h1 title.
 */
export function HelpHeader({ active }: HelpHeaderProps) {
  const title = active === 'okr-guide' ? 'OKR guide' : 'About myOKR';

  return (
    <div className="tasks-view-header help-header">
      <div className="tasks-header-left">
        <h2 className="plan-header-eyebrow tasks-title">HELP &amp; TOUR</h2>
        <div className="plan-header-title-row">
          <h1 className="plan-header-title help-header-title">{title}</h1>
        </div>
      </div>
    </div>
  );
}

interface HelpTabStripProps {
  active: HelpTab;
  onSelectTab: (tab: HelpTab) => void;
}

/**
 * Help & tour in-content tab strip — reuses .plan-tab-strip / .plan-tab styles
 * for exact visual parity with Focus, Plan, Progress, and Settings.
 */
export default function HelpTabStrip({ active, onSelectTab }: HelpTabStripProps) {
  return (
    <div className="plan-tab-strip help-tabs">
      <div className="plan-tabs">
        <button
          type="button"
          className={`plan-tab${active === 'okr-guide' ? ' active' : ''}`}
          onClick={() => onSelectTab('okr-guide')}
        >
          <span>OKR guide</span>
        </button>
        <button
          type="button"
          className={`plan-tab${active === 'about' ? ' active' : ''}`}
          onClick={() => onSelectTab('about')}
        >
          <span>About</span>
        </button>
      </div>
      <span className="plan-cycle-week help-strip-meta">
        v{__APP_VERSION__} · Local-first
      </span>
    </div>
  );
}
