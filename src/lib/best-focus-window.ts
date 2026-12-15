import type { DailyRecord } from './domain-types';

/** Sessions per 2-hour window before the card will crown it "best". */
const MIN_SESSIONS_PER_WINDOW = 3;
/** Total timestamped sessions in the lookback before any insight is shown. */
const MIN_TOTAL_SESSIONS = 5;
/** Default lookback window: 30 calendar days ending today. */
const DEFAULT_LOOKBACK_DAYS = 30;
const MAX_LOOKBACK_DAYS = 90;

function clampLookbackDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_LOOKBACK_DAYS;
  return Math.min(MAX_LOOKBACK_DAYS, Math.max(1, Math.floor(days)));
}

export interface BestFocusWindowResult {
  /** False when the lookback holds fewer than MIN_TOTAL_SESSIONS timestamped
   *  sessions — the card shows its unlock copy and nothing else. */
  hasData: boolean;
  /** True when some window had enough sessions to be a real recommendation. */
  hasStandout: boolean;
  /** Winning window as 'HH:00–HH:00'; '' when hasStandout is false. */
  bestWindow: string;
  /** Winning window's completion rate, 0–100. */
  rate: number;
  /** Sessions started inside the winning window (the sample behind `rate`). */
  sessionCount: number;
  insight: string;
}

interface WindowStats {
  startH: number;
  started: number;
  completed: number;
}

const fmtHour = (h: number) => `${String(h).padStart(2, '0')}:00`;

interface RecentWindowScan {
  buckets: WindowStats[];
  totalTimestamped: number;
  morningStarted: number;
  morningCompleted: number;
  afternoonStarted: number;
  afternoonCompleted: number;
}

/** Single-pass lookback scan shared by best-window and histogram views. */
function scanRecentWindows(history: DailyRecord[], now: Date, lookbackDays = DEFAULT_LOOKBACK_DAYS): RecentWindowScan {
  const safeDays = clampLookbackDays(lookbackDays);
  const cutoff = new Date(now);
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - (safeDays - 1));
  const cutoffMs = cutoff.getTime();
  // Calendar-day lookback: [today−(N-1)d 00:00, today+Nd 00:00) — everything
  // from today counts, so late-evening sessions aren't dropped mid-evening.
  const lookbackEnd = new Date(cutoff);
  lookbackEnd.setDate(lookbackEnd.getDate() + safeDays);
  const lookbackEndMs = lookbackEnd.getTime();

  const buckets: WindowStats[] = Array.from({ length: 12 }, (_, idx) => ({
    startH: idx * 2,
    started: 0,
    completed: 0,
  }));

  let afternoonStarted = 0;
  let afternoonCompleted = 0;
  let morningStarted = 0;
  let morningCompleted = 0;
  let totalTimestamped = 0;

  for (const r of history) {
    for (const s of r.sessions || []) {
      if (s.type !== 'focus' || !s.startedAt) continue;
      const startedMs = new Date(s.startedAt).getTime();
      if (!Number.isFinite(startedMs) || startedMs < cutoffMs || startedMs >= lookbackEndMs) continue;
      totalTimestamped++;
      const hour = new Date(s.startedAt).getHours();
      const idx = Math.floor(hour / 2);
      if (idx >= 0 && idx < 12) {
        buckets[idx].started++;
        if (s.completed) buckets[idx].completed++;
      }

      // "Afternoon/evening" = 16:00 onward; anything before is the other bucket.
      if (hour >= 16) {
        afternoonStarted++;
        if (s.completed) afternoonCompleted++;
      } else {
        morningStarted++;
        if (s.completed) morningCompleted++;
      }
    }
  }

  return {
    buckets,
    totalTimestamped,
    morningStarted,
    morningCompleted,
    afternoonStarted,
    afternoonCompleted,
  };
}

/**
 * BEST TIME TO FOCUS card math (Analytics screen).
 *
 * Sessions started within the last 30 calendar days are grouped into 2-hour
 * windows. A window qualifies with >= MIN_SESSIONS_PER_WINDOW starts; the
 * winner is the highest completion rate, ties broken by most sessions started
 * (volume is the habit signal when everything ties at 100%), then earliest
 * window. `now` is injectable so tests can pin the lookback cutoff.
 */
export function computeBestFocusWindow(
  history: DailyRecord[],
  now: Date = new Date(),
  lookbackDays: number = DEFAULT_LOOKBACK_DAYS,
): BestFocusWindowResult {
  const {
    buckets,
    totalTimestamped,
    morningStarted,
    morningCompleted,
    afternoonStarted,
    afternoonCompleted,
  } = scanRecentWindows(history, now, lookbackDays);

  if (totalTimestamped < MIN_TOTAL_SESSIONS) {
    return {
      hasData: false,
      hasStandout: false,
      bestWindow: '',
      rate: 0,
      sessionCount: 0,
      insight: 'Complete at least 5 focus sessions to unlock completion and time-of-day insights.',
    };
  }

  const qualifying = buckets.filter(w => w.started >= MIN_SESSIONS_PER_WINDOW);
  if (qualifying.length === 0) {
    return {
      hasData: true,
      hasStandout: false,
      bestWindow: '',
      rate: 0,
      sessionCount: 0,
      insight: 'Complete a few more sessions to reveal your best focus window.',
    };
  }

  const winner = qualifying.reduce((best, w) => {
    const rate = w.completed / w.started;
    const bestRate = best.completed / best.started;
    if (rate !== bestRate) return rate > bestRate ? w : best;
    if (w.started !== best.started) return w.started > best.started ? w : best;
    return w.startH < best.startH ? w : best;
  });

  const bestWindow = `${fmtHour(winner.startH)}–${fmtHour(winner.startH + 2)}`;

  const morningAbandonment = morningStarted > 0 ? (morningStarted - morningCompleted) / morningStarted : 0;
  const afternoonAbandonment = afternoonStarted > 0 ? (afternoonStarted - afternoonCompleted) / afternoonStarted : 0;

  // When every qualifying window is at 100%, the rate is no discriminator —
  // say so instead of dressing the volume winner up as a completion insight.
  const allPerfect = qualifying.every(w => w.completed === w.started);
  let insight: string;
  if (allPerfect) {
    insight = 'You finish what you start at any hour; this is when you start the most sessions.';
  } else if (
    winner.startH < 16 &&
    morningAbandonment > 0 &&
    afternoonAbandonment / morningAbandonment >= 1.5
  ) {
    const ratio = Math.round((afternoonAbandonment / morningAbandonment) * 10) / 10;
    insight = `Sessions started after 16:00 are abandoned ${ratio}x as often.`;
  } else {
    insight = `You have completed ${winner.completed} of ${winner.started} sessions started in this window.`;
  }

  return {
    hasData: true,
    hasStandout: true,
    bestWindow,
    rate: Math.round((winner.completed / winner.started) * 100),
    sessionCount: winner.started,
    insight,
  };
}

export interface FocusWindowBucket {
  startH: number;
  label: string;
  rangeLabel: string;
  started: number;
  completed: number;
  isBest: boolean;
}

/**
 * 12 two-hour buckets across the 24-hour clock over the same 30-day lookback
 * window as `computeBestFocusWindow`, used for the Best time to focus mini
 * distribution histogram.
 */
export function computeFocusWindowBuckets(
  history: DailyRecord[],
  bestWindow: string,
  now: Date = new Date(),
  lookbackDays: number = DEFAULT_LOOKBACK_DAYS,
): FocusWindowBucket[] {
  const { buckets } = scanRecentWindows(history, now, lookbackDays);
  return buckets.map(({ startH, started, completed }) => {
    const rangeLabel = `${fmtHour(startH)}–${fmtHour(startH + 2)}`;
    return {
      startH,
      label: String(startH).padStart(2, '0'),
      rangeLabel,
      started,
      completed,
      isBest: bestWindow !== '' && rangeLabel === bestWindow,
    };
  });
}
