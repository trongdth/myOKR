import { useState } from 'react';
import {
  ArrowRight,
  BarChart2,
  Clock,
  Cloud,
  Command,
  ExternalLink,
  HardDrive,
  Play,
  ShieldCheck,
  Smartphone,
  Target,
} from 'lucide-react';
import HelpTabStrip, { HelpHeader } from './help/HelpTabStrip';
import { LogoMark } from './shared/LogoMark';
import {
  getSessionHelpTab,
  navigateToSection,
  setSessionHelpTab,
  type HelpTab,
} from '../lib/navigation';
import '../styles/help.css';

interface HelpAppProps {
  /** Opens the Walkthrough overlay in-place without reloading the page. */
  onLaunchTour?: () => void;
}

export default function HelpApp({ onLaunchTour }: HelpAppProps) {
  const [activeTab, setActiveTab] = useState<HelpTab>(() => getSessionHelpTab());

  const handleSelectTab = (tab: HelpTab) => {
    setSessionHelpTab(tab);
    setActiveTab(tab);
  };

  return (
    <div className="pomodoro-container help-shell">
      <div className="help-shell-inner">
        <HelpHeader active={activeTab} />
        <HelpTabStrip active={activeTab} onSelectTab={handleSelectTab} />

        {activeTab === 'okr-guide' && (
          <div className="help-grid-body">
            <div className="help-col-main">
              {/* Card 1 — The myOKR Loop */}
              <section className="help-panel-card" aria-labelledby="help-loop-heading">
                <div className="panel-header-row">
                  <h3 id="help-loop-heading" className="panel-eyebrow">
                    THE MYOKR LOOP
                  </h3>
                  <span className="help-card-meta">3 core workflows</span>
                </div>

                <div className="help-loop-list">
                  <div className="help-loop-item">
                    <div className="help-loop-icon objective" aria-hidden="true">
                      <Target size={16} />
                    </div>
                    <div className="help-loop-body">
                      <div className="help-loop-head">
                        <span className="help-row-title">1 · Plan Objectives &amp; Key Results</span>
                        <button
                          type="button"
                          className="help-jump-btn"
                          onClick={() => navigateToSection('objectives')}
                        >
                          <span>Open Objectives</span>
                          <ArrowRight size={13} />
                        </button>
                      </div>
                      <p className="help-row-desc">
                        Keep 3–5 qualitative Objectives per monthly cycle with 2–4 measurable Key Results. Track progress via{' '}
                        <strong>Manual</strong> updates or automatically derive it from{' '}
                        <strong>Completed tasks</strong>, <strong>Focus pomodoros</strong>,{' '}
                        <strong>Focus hours</strong>, or <strong>Habit ticks</strong>.
                      </p>
                    </div>
                  </div>

                  <div className="help-loop-item">
                    <div className="help-loop-icon focus" aria-hidden="true">
                      <Clock size={16} />
                    </div>
                    <div className="help-loop-body">
                      <div className="help-loop-head">
                        <span className="help-row-title">2 · Execute in Focus</span>
                        <button
                          type="button"
                          className="help-jump-btn"
                          onClick={() => navigateToSection('day-plan')}
                        >
                          <span>Open Day plan</span>
                          <ArrowRight size={13} />
                        </button>
                      </div>
                      <p className="help-row-desc">
                        Link tasks to Key Results in <strong>Plan → Tasks</strong>, then let{' '}
                        <strong>Day plan</strong> rank today&apos;s queue by importance (Eisenhower priority, KR confidence, bucket) and task deadline. Run Pomodoro blocks in{' '}
                        <strong>Session</strong> with procedural ambient soundscapes and log daily consistency in{' '}
                        <strong>Habits</strong>.
                      </p>
                    </div>
                  </div>

                  <div className="help-loop-item">
                    <div className="help-loop-icon progress" aria-hidden="true">
                      <BarChart2 size={16} />
                    </div>
                    <div className="help-loop-body">
                      <div className="help-loop-head">
                        <span className="help-row-title">3 · Review in Progress</span>
                        <button
                          type="button"
                          className="help-jump-btn"
                          onClick={() => navigateToSection('weekly-review')}
                        >
                          <span>Open Weekly review</span>
                          <ArrowRight size={13} />
                        </button>
                      </div>
                      <p className="help-row-desc">
                        Check cycle pace and projected landing on <strong>Progress → Objectives</strong>, inspect deep-work trends in{' '}
                        <strong>Focus analytics</strong>, and close every finished week with the 3-step{' '}
                        <strong>Weekly review</strong> (<em>Week at a glance → Score key results → Reflect</em>).
                      </p>
                    </div>
                  </div>
                </div>
              </section>

              {/* Card 2 — Effective OKR Practices */}
              <section className="help-panel-card" aria-labelledby="help-practices-heading">
                <div className="panel-header-row">
                  <h3 id="help-practices-heading" className="panel-eyebrow">
                    EFFECTIVE OKR PRACTICES
                  </h3>
                </div>

                <ul className="help-practices-list">
                  <li>
                    <strong>Score confidence honestly:</strong> Use <em>On track</em>,{' '}
                    <em>At risk</em>, and <em>Off track</em> during Weekly reviews so stalled Key Results surface early in Focus ranking.
                  </li>
                  <li>
                    <strong>Link work before starting a session:</strong> Attributing tasks to Key Results eliminates unlinked-session gaps on the Trajectory chart.
                  </li>
                  <li>
                    <strong>Commit to one change per week:</strong> Your final Reflect prompt resurfaces in next week&apos;s recap as a concrete commitment.
                  </li>
                </ul>

                <div className="help-card-footer">
                  <a
                    href="https://code4food.work/blog/effective-okrs-with-myokr/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="help-inline-link"
                  >
                    <span>Read the full Effective OKRs guide</span>
                    <ExternalLink size={14} />
                  </a>
                </div>
              </section>
            </div>

            {/* Right Rail — Interactive Product Tour & Quick Tips */}
            <aside className="help-col-rail" aria-label="Product tour and quick tips">
              <section className="help-panel-card" aria-labelledby="help-tour-heading">
                <div className="panel-header-row">
                  <h3 id="help-tour-heading" className="panel-eyebrow">
                    INTERACTIVE PRODUCT TOUR
                  </h3>
                  <span className="help-pill-mono">3 slides</span>
                </div>

                <p className="help-row-desc">
                  Walk through how Objectives, linked Focus sessions, and Weekly reviews connect in one continuous loop. Opens in-place without interrupting an active timer.
                </p>

                <div className="help-tour-actions">
                  <button
                    type="button"
                    className="btn help-launch-tour-btn"
                    onClick={() => onLaunchTour?.()}
                  >
                    <Play size={14} fill="currentColor" />
                    <span>Launch product tour</span>
                  </button>
                </div>
              </section>

              <section className="help-panel-card" aria-labelledby="help-tips-heading">
                <div className="panel-header-row">
                  <h3 id="help-tips-heading" className="panel-eyebrow">
                    QUICK TIPS
                  </h3>
                </div>

                <div className="help-tips-list">
                  <div className="help-tip-item">
                    <div className="help-tip-icon" aria-hidden="true">
                      <Command size={15} />
                    </div>
                    <div className="help-tip-copy">
                      <span className="help-row-title">
                        Search anywhere with <kbd className="help-kbd">⌘K</kbd>
                      </span>
                      <span className="help-row-desc">
                        Press <code className="help-code-chip">⌘K</code> (or <code className="help-code-chip">Ctrl+K</code>) in Plan views to jump across open tasks, completed items, sub-tasks, and notes.
                      </span>
                    </div>
                  </div>

                  <div className="help-tip-item">
                    <div className="help-tip-icon" aria-hidden="true">
                      <HardDrive size={15} />
                    </div>
                    <div className="help-tip-copy">
                      <span className="help-row-title">Instant offline saves</span>
                      <span className="help-row-desc">
                        Every edit writes locally to your Automerge CRDT document first—no account required and zero network latency.
                      </span>
                    </div>
                  </div>
                </div>
              </section>
            </aside>
          </div>
        )}

        {activeTab === 'about' && (
          <div className="help-grid-body">
            <div className="help-col-main">
              <section className="help-panel-card" aria-labelledby="help-about-heading">
                <div className="panel-header-row">
                  <h3 id="help-about-heading" className="panel-eyebrow">
                    APPLICATION &amp; AUTHOR
                  </h3>
                  <span className="help-pill-mono">v{__APP_VERSION__}</span>
                </div>

                <div className="help-about-hero">
                  <div className="help-about-logo" aria-hidden="true">
                    <LogoMark size={34} />
                  </div>
                  <div className="help-about-copy">
                    <p className="help-about-name">myOKR</p>
                    <p className="help-row-desc">
                      Local-first OKR planning, Pomodoro focus execution, habit tracking, and guided weekly reflection.
                    </p>
                  </div>
                </div>

                <dl className="help-meta-list">
                  <div className="help-meta-row">
                    <dt>Author</dt>
                    <dd>Trong Dinh</dd>
                  </div>
                  <div className="help-meta-row">
                    <dt>Version</dt>
                    <dd className="help-mono-val">v{__APP_VERSION__}</dd>
                  </div>
                  <div className="help-meta-row">
                    <dt>Platforms</dt>
                    <dd>Desktop (macOS · Windows · Linux) &amp; Mobile</dd>
                  </div>
                  <div className="help-meta-row">
                    <dt>Storage engine</dt>
                    <dd className="help-mono-val">Automerge CRDT</dd>
                  </div>
                </dl>

                <div className="help-about-actions">
                  <a
                    href="https://github.com/trongdth/myOKR"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn help-primary-link-btn"
                  >
                    <span>GitHub repository</span>
                    <ExternalLink size={14} />
                  </a>
                  <button
                    type="button"
                    className="help-ghost-btn"
                    onClick={() => navigateToSection('sync')}
                  >
                    <Cloud size={14} />
                    <span>Configure cloud sync</span>
                  </button>
                </div>
              </section>
            </div>

            <aside className="help-col-rail" aria-label="Privacy and architecture overview">
              <section className="help-panel-card" aria-labelledby="help-arch-heading">
                <div className="panel-header-row">
                  <h3 id="help-arch-heading" className="panel-eyebrow">
                    PRIVACY &amp; ARCHITECTURE
                  </h3>
                </div>

                <div className="help-tips-list">
                  <div className="help-tip-item">
                    <div className="help-tip-icon" aria-hidden="true">
                      <HardDrive size={15} />
                    </div>
                    <div className="help-tip-copy">
                      <span className="help-row-title">Your data stays on your device</span>
                      <span className="help-row-desc">
                        All objectives, tasks, habits, and reviews live locally in a single conflict-free document with automatic backup before compaction.
                      </span>
                    </div>
                  </div>

                  <div className="help-tip-item">
                    <div className="help-tip-icon" aria-hidden="true">
                      <ShieldCheck size={15} />
                    </div>
                    <div className="help-tip-copy">
                      <span className="help-row-title">Zero telemetry &amp; BYOK sync</span>
                      <span className="help-row-desc">
                        No analytics trackers or proprietary cloud accounts. Optional sync connects directly to your own Dropbox app using OS Keychain credentials.
                      </span>
                    </div>
                  </div>

                  <div className="help-tip-item">
                    <div className="help-tip-icon" aria-hidden="true">
                      <Smartphone size={15} />
                    </div>
                    <div className="help-tip-copy">
                      <span className="help-row-title">Desktop &amp; mobile companion</span>
                      <span className="help-row-desc">
                        Built with Tauri v2 + React on desktop and Flutter + Rust on mobile, sharing one unified Automerge CRDT schema.
                      </span>
                    </div>
                  </div>
                </div>
              </section>
            </aside>
          </div>
        )}
      </div>
    </div>
  );
}
