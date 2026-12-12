import { test, expect } from '@playwright/test';
import {
  computeCyclePaceSnapshot,
  getPaceStatus,
  krValueAsOf,
  krWeekHasActivity,
  toLocalDateKey,
  type PaceCycle,
  type PaceDataContext,
  type PaceKeyResult,
  type PaceObjective,
} from '../src/lib/pace';

const SEP_CYCLE: PaceCycle = { id: 'c-sep', name: 'September 2026', month: 8, year: 2026 };

function emptyCtx(overrides: Partial<PaceDataContext> = {}): PaceDataContext {
  return {
    tasks: [],
    history: [],
    habits: [],
    reviews: [],
    focusDurationMinutes: 25,
    ...overrides,
  };
}

test.describe('computeCyclePaceSnapshot & pace timezone/live-manual hardening', () => {
  test('Day 1 (markerPct === 0) leaves krPaceMap empty and reports 0% cleanly', () => {
    // September 2026 opens Mon 2026-08-31 → on 2026-08-31 elapsed = 0%.
    const objs: PaceObjective[] = [
      { id: 'o1', cycleId: 'c-sep', title: 'Ship v2', createdAt: '2026-08-31T00:00:00Z', order: 0 },
    ];
    const krs: PaceKeyResult[] = [
      { id: 'kr1', objectiveId: 'o1', title: 'Manual KR', targetValue: 10, currentValue: 0, completionMode: 'manual', createdAt: '2026-08-31T00:00:00Z' },
    ];

    const snap = computeCyclePaceSnapshot(SEP_CYCLE, objs, krs, emptyCtx(), '2026-08-31');
    expect(snap.markerPct).toBe(0);
    expect(snap.closed).toBe(false);
    expect(snap.rollupPct).toBe(0);
    expect(snap.objectives[0]).toMatchObject({ id: 'o1', pct: 0, zero: true, paceStatus: 'on_pace' });
    expect(snap.krPaceMap.size).toBe(0);
  });

  test('mid-cycle computes derived modes, rollup, and populates krPaceMap while skipping targetValue <= 0', () => {
    // 2026-09-12 → 12/27 days elapsed = 44%.
    const objs: PaceObjective[] = [
      { id: 'o1', cycleId: 'c-sep', title: 'Focus work', createdAt: '2026-08-31T00:00:00Z', order: 0 },
      { id: 'o2', cycleId: 'c-sep', title: 'Lagging habits', createdAt: '2026-08-31T00:00:00Z', order: 1 },
    ];
    const krs: PaceKeyResult[] = [
      { id: 'kr-pomos', objectiveId: 'o1', title: 'Pomos', targetValue: 10, currentValue: 0, completionMode: 'focus_pomodoros', createdAt: '2026-08-31T00:00:00Z' },
      { id: 'kr-tasks', objectiveId: 'o1', title: 'Tasks', targetValue: 4, currentValue: 0, completionMode: 'completed_tasks', createdAt: '2026-08-31T00:00:00Z' },
      { id: 'kr-habit', objectiveId: 'o2', title: 'Habit', targetValue: 20, currentValue: 0, completionMode: 'habit', habitId: 'h1', createdAt: '2026-08-31T00:00:00Z' },
      { id: 'kr-bad-target', objectiveId: 'o2', title: 'Bad target', targetValue: 0, currentValue: 0, completionMode: 'manual', createdAt: '2026-08-31T00:00:00Z' },
    ];
    const ctx = emptyCtx({
      tasks: [
        { id: 't1', keyResultId: 'kr-pomos', isCompleted: false },
        { id: 't2', keyResultId: 'kr-tasks', isCompleted: true, completedAt: '2026-09-05' },
        { id: 't3', keyResultId: 'kr-tasks', isCompleted: true, completedAt: '2026-09-10' },
      ],
      history: [
        {
          date: '2026-09-05',
          sessions: Array.from({ length: 6 }, () => ({ type: 'focus', completed: true, taskId: 't1' })),
        },
      ],
      habits: [
        { id: 'h1', ticks: ['2026-09-01', '2026-09-02', '2026-09-03'] }, // 3/20 = 15% → at_risk at 44%
      ],
    });

    const snap = computeCyclePaceSnapshot(SEP_CYCLE, objs, krs, ctx, '2026-09-12');
    expect(snap.markerPct).toBe(44);
    expect(snap.closed).toBe(false);
    // o1: kr-pomos 60% (ahead), kr-tasks 50% (ahead) → avg 55%
    // o2: kr-habit 15% (at_risk), kr-bad-target 0% → avg 8%
    expect(snap.objectives[0]).toMatchObject({ id: 'o1', pct: 55, paceStatus: 'ahead_of_pace' });
    expect(snap.objectives[1]).toMatchObject({ id: 'o2', pct: 8, paceStatus: 'at_risk' });
    expect(snap.rollupPct).toBe(32);

    expect(snap.krPaceMap.get('kr-pomos')).toBe('ahead_of_pace');
    expect(snap.krPaceMap.get('kr-tasks')).toBe('ahead_of_pace');
    expect(snap.krPaceMap.get('kr-habit')).toBe('at_risk');
    expect(snap.krPaceMap.has('kr-bad-target')).toBe(false);
  });

  test('closed cycle (final Sunday and trailing calendar days) clamps to span.end and empties krPaceMap', () => {
    // Sep 2026 closes Sun 2026-09-27. On 2026-09-29 (still September in calendar!),
    // closed === true, markerPct === 100, and activity on 2026-09-28/29 must be excluded.
    const objs: PaceObjective[] = [
      { id: 'o1', cycleId: 'c-sep', title: 'Ship', createdAt: '2026-08-31T00:00:00Z', order: 0 },
    ];
    const krs: PaceKeyResult[] = [
      { id: 'kr-t', objectiveId: 'o1', title: 'Tasks', targetValue: 4, currentValue: 0, completionMode: 'completed_tasks', createdAt: '2026-08-31T00:00:00Z' },
    ];
    const ctx = emptyCtx({
      tasks: [
        { id: 't1', keyResultId: 'kr-t', isCompleted: true, completedAt: '2026-09-20' },
        { id: 't2', keyResultId: 'kr-t', isCompleted: true, completedAt: '2026-09-29' }, // after closed date
      ],
    });

    const snap = computeCyclePaceSnapshot(SEP_CYCLE, objs, krs, ctx, '2026-09-29');
    expect(snap.markerPct).toBe(100);
    expect(snap.closed).toBe(true);
    expect(snap.objectives[0].pct).toBe(25); // only t1 counts, not t2
    expect(snap.krPaceMap.size).toBe(0);
  });

  test('toLocalDateKey normalizes ISO timestamps to local calendar day while preserving date-only strings', () => {
    expect(toLocalDateKey('2026-09-12')).toBe('2026-09-12');

    // Construct timestamps near both day boundaries in local time:
    // 23:30 local shifts forward in UTC- zones; 00:30 local shifts backward in UTC+ zones.
    const localLate = new Date(2026, 8, 12, 23, 30, 0).toISOString();
    const localEarly = new Date(2026, 8, 12, 0, 30, 0).toISOString();
    expect(toLocalDateKey(localLate)).toBe('2026-09-12');
    expect(toLocalDateKey(localEarly)).toBe('2026-09-12');
    expect(toLocalDateKey('not-a-date')).toBe('not-a-date');
    expect(toLocalDateKey('')).toBe('');

    const kr: PaceKeyResult = {
      id: 'kr-t', objectiveId: 'o1', title: 'Tasks', targetValue: 2, currentValue: 0,
      completionMode: 'completed_tasks', createdAt: '2026-08-31T00:00:00Z',
    };
    const ctx = emptyCtx({
      tasks: [
        { id: 't1', keyResultId: 'kr-t', isCompleted: true, completedAt: localLate },
        { id: 't2', keyResultId: 'kr-t', isCompleted: true, completedAt: localEarly },
      ],
    });
    expect(krValueAsOf(kr, SEP_CYCLE, ctx, '2026-09-12', 0)).toBe(2);
    expect(krWeekHasActivity(kr, SEP_CYCLE, ctx, '2026-09-07', '2026-09-13')).toBe(true);
  });

  test('live manual KR updated mid-week after a completed review reflects newer kr.currentValue without leaking into historical weeks', () => {
    const objs: PaceObjective[] = [
      { id: 'o1', cycleId: 'c-sep', title: 'Write essays', createdAt: '2026-08-31T00:00:00Z', order: 0 },
    ];
    const krs: PaceKeyResult[] = [
      {
        id: 'kr-m', objectiveId: 'o1', title: '4 essays', targetValue: 4, currentValue: 3,
        completionMode: 'manual', createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-09-10T14:00:00Z',
      },
    ];
    const ctx = emptyCtx({
      reviews: [
        {
          weekStartDate: '2026-08-31',
          completedAt: '2026-09-06T20:00:00Z',
          entries: [{ keyResultId: 'kr-m', currentValue: 1 }],
        },
      ],
    });

    // Live snapshot honors the mid-week manual update (3/4 = 75%), not stale week-1 review (1/4 = 25%).
    const snap = computeCyclePaceSnapshot(SEP_CYCLE, objs, krs, ctx, '2026-09-12');
    expect(snap.objectives[0].pct).toBe(75);
    expect(snap.krPaceMap.get('kr-m')).toBe('ahead_of_pace');

    // Historical reconstruction for week 1 (liveManual = false, manualFallback = 0) stays at 1.
    expect(krValueAsOf(krs[0], SEP_CYCLE, ctx, '2026-09-06', 0)).toBe(1);
  });

  test('null cycle, focus_hours, 0-KR objective, behind_pace map, and >100% overshoot clamping', () => {
    const nullSnap = computeCyclePaceSnapshot(null, [], [], emptyCtx(), '2026-09-12');
    expect(nullSnap.span).toBeNull();
    expect(nullSnap.markerPct).toBe(0);
    expect(nullSnap.closed).toBe(false);
    expect(nullSnap.rollupPct).toBe(0);
    expect(nullSnap.krCount).toBe(0);
    expect(nullSnap.objectives).toEqual([]);
    expect(nullSnap.krPaceMap.size).toBe(0);

    // 2026-09-12 -> markerPct = 44%.
    const objs: PaceObjective[] = [
      { id: 'o-hours', cycleId: 'c-sep', title: 'Focus hours', createdAt: '2026-08-31T00:00:00Z', order: 0 },
      { id: 'o-empty', cycleId: 'c-sep', title: 'No KRs', createdAt: '2026-08-31T00:00:00Z', order: 1 },
      { id: 'o-over', cycleId: 'c-sep', title: 'Overshoot', createdAt: '2026-08-31T00:00:00Z', order: 2 },
    ];
    const krs: PaceKeyResult[] = [
      // 4 pomos * 30m = 2h out of 6h -> 33% (marker 44%, delta -11 -> behind_pace)
      { id: 'kr-hrs', objectiveId: 'o-hours', title: 'Hours', targetValue: 6, currentValue: 0, completionMode: 'focus_hours', createdAt: '2026-08-31T00:00:00Z' },
      // 8/4 tasks = 200% -> clamped to 100%
      { id: 'kr-over', objectiveId: 'o-over', title: 'Tasks', targetValue: 2, currentValue: 0, completionMode: 'completed_tasks', createdAt: '2026-08-31T00:00:00Z' },
    ];
    const ctx = emptyCtx({
      focusDurationMinutes: 30,
      tasks: [
        { id: 'th', keyResultId: 'kr-hrs', isCompleted: false },
        { id: 't1', keyResultId: 'kr-over', isCompleted: true, completedAt: '2026-09-02' },
        { id: 't2', keyResultId: 'kr-over', isCompleted: true, completedAt: '2026-09-03' },
        { id: 't3', keyResultId: 'kr-over', isCompleted: true, completedAt: '2026-09-04' },
        { id: 't4', keyResultId: 'kr-over', isCompleted: true, completedAt: '2026-09-05' },
      ],
      history: [
        {
          date: '2026-09-05',
          sessions: Array.from({ length: 4 }, () => ({ type: 'focus', completed: true, taskId: 'th' })),
        },
      ],
    });
    const objCopy = objs.map(o => ({ ...o }));
    const krCopy = krs.map(k => ({ ...k }));
    const snap = computeCyclePaceSnapshot(SEP_CYCLE, objs, krs, ctx, '2026-09-12');

    expect(objs).toEqual(objCopy);
    expect(krs).toEqual(krCopy);
    expect(snap.objectives[0]).toMatchObject({ id: 'o-hours', pct: 33, paceStatus: 'behind_pace', krCount: 1 });
    expect(snap.objectives[1]).toMatchObject({ id: 'o-empty', pct: 0, zero: true, krCount: 0, paceStatus: 'at_risk' });
    expect(snap.objectives[2]).toMatchObject({ id: 'o-over', pct: 100, paceStatus: 'ahead_of_pace' });
    expect(snap.rollupPct).toBe(44); // (33 + 0 + 100) / 3 = 44.33 -> 44
    expect(snap.krPaceMap.get('kr-hrs')).toBe('behind_pace');
    expect(snap.krPaceMap.get('kr-over')).toBe('ahead_of_pace');
  });

  test('review guards: ignores drafts, prevents reopened-draft leak, and ignores invalid or stale updatedAt', () => {
    const baseKr: PaceKeyResult = {
      id: 'kr-m', objectiveId: 'o1', title: 'Essays', targetValue: 4, currentValue: 4,
      completionMode: 'manual', createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-09-10T10:00:00Z',
    };
    const completedReview = {
      weekStartDate: '2026-08-31',
      completedAt: '2026-09-06T20:00:00Z',
      entries: [{ keyResultId: 'kr-m', currentValue: 1 }],
    };

    // Uncompleted draft in week 2 with value matching kr.currentValue (reopenReview simulation):
    // must stay at completed week-1 value (1) instead of leaking draft value (4).
    const ctxReopened = emptyCtx({
      reviews: [
        completedReview,
        { weekStartDate: '2026-09-07', entries: [{ keyResultId: 'kr-m', currentValue: 4 }] },
      ],
    });
    expect(krValueAsOf(baseKr, SEP_CYCLE, ctxReopened, '2026-09-12', 4, { liveManual: true })).toBe(1);

    // Same-week draft only (no prior completed review) -> ignored when manualFallback = 0, returns 4 when live currentValue passed and no completed review exists
    const ctxDraftOnly = emptyCtx({
      reviews: [{ weekStartDate: '2026-08-31', entries: [{ keyResultId: 'kr-m', currentValue: 2 }] }],
    });
    expect(krValueAsOf(baseKr, SEP_CYCLE, ctxDraftOnly, '2026-09-12', 0, { liveManual: true })).toBe(0);

    // Invalid or older updatedAt -> falls back to latest completed review entry (1)
    const ctxCompletedOnly = emptyCtx({ reviews: [completedReview] });
    expect(
      krValueAsOf({ ...baseKr, updatedAt: 'not-a-timestamp' }, SEP_CYCLE, ctxCompletedOnly, '2026-09-12', 4, { liveManual: true }),
    ).toBe(1);
    expect(
      krValueAsOf({ ...baseKr, updatedAt: '2026-09-05T12:00:00Z' }, SEP_CYCLE, ctxCompletedOnly, '2026-09-12', 4, { liveManual: true }),
    ).toBe(1);
    // Live mode false (closed cycle) ignores newer manual edit too
    expect(krValueAsOf(baseKr, SEP_CYCLE, ctxCompletedOnly, '2026-09-27', 4, { liveManual: false })).toBe(1);
  });

  test('getPaceStatus exact threshold boundaries (-5 / -6 / -20 / -21 / 0 / +1)', () => {
    expect(getPaceStatus(51, 50)).toBe('ahead_of_pace');
    expect(getPaceStatus(50, 50)).toBe('on_pace');
    expect(getPaceStatus(45, 50)).toBe('on_pace');
    expect(getPaceStatus(44, 50)).toBe('behind_pace');
    expect(getPaceStatus(30, 50)).toBe('behind_pace');
    expect(getPaceStatus(29, 50)).toBe('at_risk');
    expect(getPaceStatus(0, 50)).toBe('at_risk');
  });
});
