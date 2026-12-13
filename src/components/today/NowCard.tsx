import { Play } from 'lucide-react';
import { ignoreHeldActivation } from '../../lib/a11y';
import type { PomodoroTask } from '../../lib/pomodoro-storage';
import type { KeyResult, Objective, Confidence } from '../../lib/okr-storage';
import { CONFIDENCE_META, formatKrSubtitle } from '../../lib/okr-storage';
import type { ScoreBreakdown } from '../../lib/today-focus';
import { todaysSlice } from '../../lib/today-focus';

// The pill visual per confidence. at_risk and off_track share the red state;
// not_set is neutral gray (unknown ≠ healthy); no KR link → no pill at all.
const PILL_CLASS: Record<Confidence, string> = {
  on_track: 'on-track',
  at_risk: 'at-risk',
  off_track: 'at-risk',
  not_set: 'not-set',
};

interface NowCardProps {
  task: PomodoroTask & { _score: ScoreBreakdown };
  kr?: KeyResult;
  objective?: Objective;
  maxShare: number;
  onStart: () => void;
  onSkip: () => void;
}

export default function NowCard({ task, kr, objective, maxShare, onStart, onSkip }: NowCardProps) {
  const completed = task.completedPomodoros || 0;
  const estimated = task.estimatedPomodoros || 1;
  const slice = todaysSlice(task, maxShare);
  const targetForDisplay = Math.min(estimated, completed + slice);

  const krText = formatKrSubtitle(kr, objective);

  // Render max 8 pomo segments for compact visualization
  const maxSegments = Math.min(8, Math.max(1, targetForDisplay));
  const filledSegments = Math.min(completed, maxSegments);

  return (
    <div className="focus-card today-now-card">
      <div className="today-now-main">
        {/* Row 1: Now indicator + Status */}
        <div className="today-now-badge-row">
          <span className="today-now-rank-pill">Now</span>
          {kr && (
            <span className={`today-now-status-pill ${PILL_CLASS[kr.confidence]}`}>
              <span className="today-status-dot" aria-hidden="true" />
              {CONFIDENCE_META[kr.confidence].label}
            </span>
          )}
        </div>

        {/* Row 2: Task Title & KR Link */}
        <div className="today-now-title-block">
          <h2 className="today-now-title" title={task.title}>
            {task.title}
          </h2>
          <div className="today-now-kr-row">
            <div className="today-now-kr-text" title={krText}>
              {kr && <span className="today-kr-dot" />}
              <span>{krText}</span>
            </div>
          </div>
        </div>

        {/* Row 3: Pomodoro Progress Segment Row */}
        <div className="today-now-pomo-bar-row">
          <div className="today-now-pomo-bar">
            {Array.from({ length: maxSegments }).map((_, idx) => (
              <div
                key={idx}
                className={`today-pomo-segment ${idx < filledSegments ? 'filled' : ''}`}
              />
            ))}
            <span className="today-now-pomo-count">
              {completed}/{targetForDisplay} pomodoros
            </span>
          </div>
        </div>
      </div>

      {/* Action Buttons: Start focus & Skip */}
      <div className="today-now-actions">
        <button
          className="btn today-btn-start"
          onClick={onStart}
          // Focus lands here after a drift nudge action: a held Enter must not start a session.
          onKeyDown={ignoreHeldActivation}
          title="Start focus session with this task"
        >
          <Play size={15} fill="currentColor" />
          <span>Start focus</span>
        </button>

        <button
          className="today-btn-skip"
          onClick={onSkip}
          title="Skip this task for today"
        >
          <span>Skip</span>
        </button>
      </div>
    </div>
  );
}
