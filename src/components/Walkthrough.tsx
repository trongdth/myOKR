import { useState, useRef, useCallback, useEffect } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { LogoMark } from './shared/LogoMark';
import '../styles/walkthrough.css';

interface WalkthroughProps {
  onComplete: (dismissed: boolean) => void;
  /** Called when closing a relaunched tour without changing persisted onboarding state. */
  onDismiss?: () => void;
  /** True when opened from Help & tour (hides "Don't show again" and preserves dismissed state). */
  relaunchMode?: boolean;
}

interface SlideData {
  stepLabel: string;
  title: string;
  description: string;
}

const SLIDES: SlideData[] = [
  {
    stepLabel: 'Plan',
    title: 'Set objectives & key results',
    description:
      "Define what you want to achieve and how you'll measure success. Objectives set direction; key results quantify progress.",
  },
  {
    stepLabel: 'Focus',
    title: 'Link tasks to key results',
    description:
      'Break your key results into daily tasks and run Pomodoro focus blocks so progress rolls up automatically.',
  },
  {
    stepLabel: 'Progress',
    title: 'Review progress weekly',
    description:
      'Track cycle pace against target, score key result confidence each week, and carry one concrete adjustment forward.',
  },
];

// ===== ARCHITECTURAL VECTOR SCHEMATICS (100% CSS token-styled, zero raw hex/emoji) =====

function ObjectiveIllustration() {
  return (
    <svg viewBox="0 0 420 220" fill="none" className="walkthrough-svg" aria-hidden="true">
      {/* Main Objective panel */}
      <rect x="26" y="20" width="368" height="180" rx="12" className="wt-card" />

      {/* Objective header row */}
      <circle cx="48" cy="46" r="5" className="wt-dot-objective" />
      <text x="62" y="50" className="wt-label-strong">Ship v2.0 desktop studio</text>
      <text x="372" y="50" textAnchor="end" className="wt-mono-objective">74%</text>

      {/* Hairline divider */}
      <line x1="42" y1="68" x2="378" y2="68" className="wt-divider" />

      {/* KR 1 */}
      <text x="44" y="96" className="wt-label">Complete core onboarding flows</text>
      <text x="372" y="96" textAnchor="end" className="wt-mono-muted">85%</text>
      <rect x="44" y="106" width="328" height="6" rx="3" className="wt-track" />
      <rect x="44" y="106" width="279" height="6" rx="3" className="wt-fill-success" />
      <line x1="256" y1="103" x2="256" y2="115" className="wt-pace-tick" />

      {/* KR 2 */}
      <text x="44" y="138" className="wt-label">Log 40 deep-work pomodoros</text>
      <text x="372" y="138" textAnchor="end" className="wt-mono-muted">62%</text>
      <rect x="44" y="148" width="328" height="6" rx="3" className="wt-track" />
      <rect x="44" y="148" width="203" height="6" rx="3" className="wt-fill-focus" />
      <line x1="256" y1="145" x2="256" y2="157" className="wt-pace-tick" />

      {/* KR 3 */}
      <text x="44" y="178" className="wt-label">Keep weekly reviews on cadence</text>
      <text x="372" y="178" textAnchor="end" className="wt-mono-muted">75%</text>
      <rect x="44" y="188" width="328" height="6" rx="3" className="wt-track" />
      <rect x="44" y="188" width="246" height="6" rx="3" className="wt-fill-objective" />
      <line x1="256" y1="185" x2="256" y2="197" className="wt-pace-tick" />
    </svg>
  );
}

function TasksIllustration() {
  return (
    <svg viewBox="0 0 420 220" fill="none" className="walkthrough-svg" aria-hidden="true">
      {/* Left panel: Ranked Day Plan queue */}
      <rect x="20" y="24" width="212" height="172" rx="12" className="wt-card" />
      <text x="36" y="48" className="wt-label-muted">Day plan</text>
      <line x1="34" y1="58" x2="218" y2="58" className="wt-divider" />

      {/* Active top row (#1) */}
      <rect x="30" y="68" width="192" height="36" rx="8" className="wt-row-active" />
      <rect x="30" y="74" width="3" height="24" rx="1.5" className="wt-fill-focus" />
      <text x="44" y="84" className="wt-mono-focus">01</text>
      <text x="64" y="84" className="wt-label-strong">Design review spec</text>
      <text x="64" y="98" className="wt-meta">Key result · 2 pomos</text>

      {/* Row 2 (completed) */}
      <circle cx="46" cy="128" r="7" className="wt-check-circle" />
      <polyline points="42.5,128 45,130.5 49.5,125.5" className="wt-check-mark" />
      <text x="62" y="131" className="wt-label-muted">Audit sidebar layout</text>
      <line x1="34" y1="146" x2="218" y2="146" className="wt-divider" />

      {/* Row 3 */}
      <circle cx="46" cy="168" r="7" className="wt-empty-circle" />
      <text x="62" y="171" className="wt-label">Polish session timer</text>

      {/* Flow connector */}
      <line x1="232" y1="110" x2="256" y2="110" className="wt-connector" />
      <polygon points="256,106 263,110 256,114" className="wt-arrow-focus" />

      {/* Right panel: Focus Session Ring */}
      <rect x="266" y="24" width="134" height="172" rx="12" className="wt-card" />
      <circle cx="333" cy="100" r="42" className="wt-ring-track" />
      <circle
        cx="333"
        cy="100"
        r="42"
        className="wt-ring-fill"
        strokeDasharray="192 264"
        transform="rotate(-90 333 100)"
      />
      <text x="333" y="105" textAnchor="middle" className="wt-mono-kpi">25:00</text>
      <text x="333" y="168" textAnchor="middle" className="wt-meta">Session 1 of 4</text>
    </svg>
  );
}

function ReviewIllustration() {
  return (
    <svg viewBox="0 0 420 220" fill="none" className="walkthrough-svg" aria-hidden="true">
      {/* Left panel: Weekly review steps */}
      <rect x="20" y="24" width="152" height="172" rx="12" className="wt-card" />
      <text x="36" y="48" className="wt-label-muted">Weekly review</text>
      <line x1="34" y1="58" x2="158" y2="58" className="wt-divider" />

      {/* Step 1 checked */}
      <circle cx="44" cy="84" r="8" className="wt-check-circle" />
      <polyline points="40.5,84 43,86.5 47.5,81.5" className="wt-check-mark" />
      <text x="60" y="88" className="wt-label">Week at a glance</text>

      {/* Step 2 checked */}
      <circle cx="44" cy="122" r="8" className="wt-check-circle" />
      <polyline points="40.5,122 43,124.5 47.5,119.5" className="wt-check-mark" />
      <text x="60" y="126" className="wt-label">Score key results</text>

      {/* Step 3 active */}
      <circle cx="44" cy="160" r="8" className="wt-step-active" />
      <text x="44" y="164" textAnchor="middle" className="wt-mono-focus">3</text>
      <text x="60" y="164" className="wt-label-strong">Reflect &amp; commit</text>

      {/* Right panel: Trajectory chart */}
      <rect x="186" y="24" width="214" height="172" rx="12" className="wt-card" />
      <text x="202" y="48" className="wt-label-strong">Trajectory</text>
      <circle cx="332" cy="44" r="3.5" className="wt-dot-success" />
      <text x="340" y="48" className="wt-meta">On pace</text>

      {/* Chart gridlines */}
      <line x1="204" y1="74" x2="382" y2="74" className="wt-grid" />
      <line x1="204" y1="110" x2="382" y2="110" className="wt-grid" />
      <line x1="204" y1="146" x2="382" y2="146" className="wt-divider" />

      {/* Pace diagonal */}
      <line x1="204" y1="146" x2="382" y2="74" className="wt-pace-line" />

      {/* Actual polyline + projection */}
      <polyline points="204,146 248,128 292,108 336,92" className="wt-actual-line" />
      <line x1="336" y1="92" x2="382" y2="78" className="wt-proj-line" />
      <circle cx="204" cy="146" r="3" className="wt-dot-focus" />
      <circle cx="248" cy="128" r="3" className="wt-dot-focus" />
      <circle cx="292" cy="108" r="3" className="wt-dot-focus" />
      <circle cx="336" cy="92" r="3.5" className="wt-dot-focus" />

      {/* Axis labels */}
      <text x="204" y="166" className="wt-mono-axis">W1</text>
      <text x="248" y="166" textAnchor="middle" className="wt-mono-axis">W2</text>
      <text x="292" y="166" textAnchor="middle" className="wt-mono-axis">W3</text>
      <text x="336" y="166" textAnchor="middle" className="wt-mono-axis">W4</text>
      <text x="382" y="166" textAnchor="end" className="wt-mono-axis">end</text>
    </svg>
  );
}

const ILLUSTRATIONS = [<ObjectiveIllustration />, <TasksIllustration />, <ReviewIllustration />];

export default function Walkthrough({
  onComplete,
  onDismiss,
  relaunchMode = false,
}: WalkthroughProps) {
  const [current, setCurrent] = useState(0);
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const startBtnRef = useRef<HTMLButtonElement>(null);
  const startXRef = useRef(0);
  const draggingRef = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
      startBtnRef.current?.focus();
    }
    return () => {
      if (dialog && dialog.open) {
        dialog.close();
      }
    };
  }, []);

  const handleCloseAction = useCallback(() => {
    if (relaunchMode && onDismiss) {
      onDismiss();
    } else {
      onComplete(dontShowAgain);
    }
  }, [relaunchMode, onDismiss, onComplete, dontShowAgain]);

  const goTo = useCallback((index: number) => {
    if (index < 0 || index >= SLIDES.length) return;
    setCurrent(index);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setCurrent((c) => Math.min(SLIDES.length - 1, c + 1));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setCurrent((c) => Math.max(0, c - 1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    startXRef.current = e.clientX;
    draggingRef.current = true;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }, []);

  const handlePointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      const delta = e.clientX - startXRef.current;
      if (Math.abs(delta) > 50) {
        goTo(delta < 0 ? current + 1 : current - 1);
      }
    },
    [current, goTo],
  );

  return (
    <dialog
      ref={dialogRef}
      className="walkthrough-overlay"
      aria-label="myOKR onboarding tour"
      onCancel={(e) => {
        e.preventDefault();
        handleCloseAction();
      }}
    >
      <div className="walkthrough-shell">
        <div className="walkthrough-header">
          <div className="walkthrough-logo">
            <LogoMark size={22} />
            <strong>myOKR</strong>
          </div>
          <span className="walkthrough-step-counter">
            {current + 1} / {SLIDES.length} · {SLIDES[current].stepLabel}
          </span>
          <button
            type="button"
            className="walkthrough-close-btn"
            aria-label="Close tour"
            onClick={handleCloseAction}
          >
            <X size={16} />
          </button>
        </div>

        <div
          className="walkthrough-slides"
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
        >
          <div
            className="walkthrough-track"
            style={{ transform: `translateX(-${current * 100}%)` }}
          >
            {SLIDES.map((slide, i) => (
              <div
                key={slide.stepLabel}
                className="walkthrough-slide"
                aria-hidden={i !== current}
              >
                <div className="walkthrough-illustration">{ILLUSTRATIONS[i]}</div>
                {i === current ? (
                  <h2 className="walkthrough-title">{slide.title}</h2>
                ) : (
                  <p className="walkthrough-title" aria-hidden="true">{slide.title}</p>
                )}
                <p className="walkthrough-description">{slide.description}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="walkthrough-indicators">
          <button
            type="button"
            className="walkthrough-step-btn"
            onClick={() => goTo(current - 1)}
            disabled={current === 0}
            aria-label="Previous slide"
          >
            <ChevronLeft size={15} />
            <span>Back</span>
          </button>

          <div className="walkthrough-dots">
            {SLIDES.map((slide, i) => (
              <button
                key={slide.stepLabel}
                type="button"
                className={`walkthrough-dot-btn${i === current ? ' active' : ''}`}
                onClick={() => goTo(i)}
                aria-label={`Go to slide ${i + 1}`}
                aria-current={i === current ? 'step' : undefined}
              >
                <span className={`walkthrough-dot${i === current ? ' active' : ''}`} />
              </button>
            ))}
          </div>

          <button
            type="button"
            className="walkthrough-step-btn"
            onClick={() => goTo(current + 1)}
            disabled={current === SLIDES.length - 1}
            aria-label="Next slide"
          >
            <span>Next</span>
            <ChevronRight size={15} />
          </button>
        </div>

        <div className="walkthrough-footer">
          {!relaunchMode && (
            <label className="walkthrough-dont-show">
              <input
                type="checkbox"
                checked={dontShowAgain}
                onChange={(e) => setDontShowAgain(e.target.checked)}
              />
              <span>Don&apos;t show again</span>
            </label>
          )}

          <button
            ref={startBtnRef}
            type="button"
            className="walkthrough-btn-start"
            onClick={handleCloseAction}
          >
            {relaunchMode ? 'Done' : 'Get Started'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
