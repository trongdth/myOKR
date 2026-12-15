import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { computeBestFocusWindow, computeFocusWindowBuckets } from '../../../src/lib/best-focus-window';
import { getExclusiveCycleForDate, getExclusiveCycleMondays } from '../../../src/lib/cycle-windows';
import { parseDateKey, parseIsoDateParts } from '../../../src/lib/date-utils';
import type { DailyRecord, OKRCycle, ReviewEntry, WeeklyReview } from '../../../src/lib/domain-types';
import { pickMonthCycle } from '../../../src/lib/month-cycle';
import {
  computeFocusBreakdown,
  computeFocusStreak,
  getEffectiveCurrentValueAsOf,
} from '../../../src/lib/okr-pure';
import {
  addDaysStr,
  buildEntitySeries,
  computeCyclePaceSnapshot,
  computeWhyRows,
  countUnlinkedSessionsLastWeek,
  getCycleSpan,
  getPaceStatus,
  getProjectedLanding,
  pickWorst,
  toLocalDateKey,
  type CycleSpan,
  type PaceDataContext,
} from '../../../src/lib/pace';
import {
  buildReflectPrompts,
  computeAtRiskStreaks,
  computeKrMoves,
  computeWeekGlance,
  countWeekSessions,
  type ReviewInsightsInput,
} from '../../../src/lib/review-insights';
import { weekStartOf } from '../../../src/lib/review-nudge';
import {
  commitmentForWeek,
  findReviewForWeek,
  isDraftReview,
  isFinishedWeek,
  weekEndOf,
  weekReviewState,
} from '../../../src/lib/review-weeks';
import { getDailyPomodoroBudget } from '../../../src/lib/today-focus-pure';
import {
  CAP_LONG_TEXT,
  CAP_ONE_CHANGE,
  CAP_TEXT,
  CAP_TITLE,
  READ_ONLY_ANNOTATIONS,
  ToolInputError,
  assertMonday,
  buildPaceCtx,
  capText,
  countScoredEntries,
  idSchema,
  indexById,
  isoDateSchema,
  mondayIsoDateSchema,
  requireCycleIfGiven,
  resolvePlanCycle,
  resolveToday,
  sortCyclesNewestFirst,
  summarizeCycleHeader,
  withReadState,
} from './common';

const MAX_OBJECTIVES = 50;
const MAX_KRS_PER_OBJ = 100;
const MAX_ENTRIES = 100;
const MAX_PROMPTS = 30;
const MAX_AT_RISK = 50;
const MAX_PBY_KR = 100;

function aggregateHistoryByDate(history: readonly DailyRecord[]): DailyRecord[] {
  const byDate = new Map<string, DailyRecord>();
  for (const r of history) {
    if (parseIsoDateParts(r.date) === null) continue;
    const date = r.date.trim();
    const existing = byDate.get(date);
    if (!existing) {
      byDate.set(date, {
        date,
        completedPomodoros: r.completedPomodoros,
        totalFocusMinutes: r.totalFocusMinutes,
        tasksCompleted: r.tasksCompleted,
        sessions: [...r.sessions],
      });
    } else {
      existing.completedPomodoros += r.completedPomodoros;
      existing.totalFocusMinutes += r.totalFocusMinutes;
      existing.tasksCompleted += r.tasksCompleted;
      existing.sessions.push(...r.sessions);
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function buildSelectedTarget(
  kind: 'objective' | 'kr',
  id: string,
  title: string,
  paceStatus: string | null,
  entity: Parameters<typeof computeWhyRows>[0],
  cycle: OKRCycle,
  span: CycleSpan | null,
  closed: boolean,
  ctx: PaceDataContext,
  todayISO: string,
) {
  return {
    targetKind: kind,
    id,
    title: capText(title, CAP_TITLE),
    paceStatus,
    whyRows: span && !closed
      ? computeWhyRows(entity, cycle, span, ctx, todayISO, closed)
      : null,
    trajectory: span
      ? buildEntitySeries(entity, cycle, span, ctx, todayISO)
      : null,
  };
}

function formatReviewEntry(
  entry: ReviewEntry,
  values?: { previousValue: number; currentValue: number },
) {
  return {
    keyResultId: entry.keyResultId,
    previousValue: values?.previousValue ?? entry.previousValue,
    currentValue: values?.currentValue ?? entry.currentValue,
    confidence: entry.confidence,
    ...(entry.note !== undefined ? { note: capText(entry.note, CAP_TEXT) } : {}),
  };
}

function capRecordEntries(record: Record<string, number>, maxKeys: number): Record<string, number> {
  const entries = Object.entries(record);
  if (entries.length <= maxKeys) return record;
  return Object.fromEntries(entries.slice(0, maxKeys));
}

function formatReviewSummary(
  review: WeeklyReview,
  entries: Array<Record<string, unknown>>,
) {
  const rawPrompts = review.prompts ?? [];
  return {
    id: review.id,
    weekStartDate: review.weekStartDate,
    weekEndDate: review.weekEndDate,
    cycleId: review.cycleId,
    completedAt: review.completedAt ?? null,
    ...(typeof review.reflection === 'string' && review.reflection !== ''
      ? { reflection: capText(review.reflection, 2000) }
      : {}),
    entries: entries.slice(0, MAX_ENTRIES),
    entriesTotal: entries.length,
    entriesTruncated: entries.length > MAX_ENTRIES,
    prompts: rawPrompts.slice(0, MAX_PROMPTS).map((p) => ({
      id: p.id,
      type: p.type,
      ...(p.keyResultId ? { keyResultId: p.keyResultId } : {}),
      text: capText(p.text, CAP_TITLE),
      answer: capText(p.answer, CAP_LONG_TEXT),
    })),
    promptsTotal: rawPrompts.length,
    promptsTruncated: rawPrompts.length > MAX_PROMPTS,
    pomodoroStats: {
      totalPomodoros: review.pomodoroStats.totalPomodoros,
      totalFocusMinutes: review.pomodoroStats.totalFocusMinutes,
      tasksCompleted: review.pomodoroStats.tasksCompleted,
      pomodorosByKeyResult: capRecordEntries(review.pomodoroStats.pomodorosByKeyResult, MAX_PBY_KR),
    },
  };
}

export function registerAnalyticsTools(server: McpServer): void {
  server.registerTool(
    'analytics_get_focus_summary',
    {
      title: 'Get Focus Summary Analytics',
      description:
        'Returns today focus metrics vs daily budget, focus streak, rolling lookback stats (1–90 days), Best Time to Focus windows, and cycle objective focus breakdown.',
      inputSchema: {
        lookbackDays: z.number().int().min(1).max(90).default(30),
        cycleId: idSchema.optional(),
        today: isoDateSchema.optional().describe('Optional local date override (YYYY-MM-DD)'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withReadState(({ exists, dataPath, message, state }, args) => {
      const { todayISO, todayDate } = resolveToday(args.today);
      const targetCycle = resolvePlanCycle(state, todayDate, args.cycleId);
      const validHistory = aggregateHistoryByDate(state.history);

      const dailyBudget = getDailyPomodoroBudget(state.settings);
      const dailyGoalMinutes = dailyBudget * (state.settings.focusDuration || 25);
      const todayRec = validHistory.find((r) => r.date === todayISO);
      const todaySessions = todayRec?.completedPomodoros ?? 0;
      const todayMinutes = todayRec?.totalFocusMinutes ?? 0;
      const percentOfGoal = dailyGoalMinutes > 0
        ? Math.min(100, Math.round((todayMinutes / dailyGoalMinutes) * 100))
        : 0;

      const streak = computeFocusStreak(validHistory, todayDate);

      const windowStart = addDaysStr(todayISO, -(args.lookbackDays - 1));
      const lookbackDaysData = validHistory
        .filter((r) => r.date >= windowStart && r.date <= todayISO)
        .map((r) => ({
          date: r.date,
          completedPomodoros: r.completedPomodoros,
          totalFocusMinutes: r.totalFocusMinutes,
          completedFocusSessions: r.sessions.filter((s) => s.type === 'focus' && s.completed).length,
        }));

      const totalSessions = lookbackDaysData.reduce((s, d) => s + d.completedPomodoros, 0);
      const totalMinutes = lookbackDaysData.reduce((s, d) => s + d.totalFocusMinutes, 0);
      const activeDays = lookbackDaysData.filter((d) => d.completedPomodoros > 0).length;

      const bestFocusWindow = computeBestFocusWindow(validHistory, todayDate, args.lookbackDays);
      const focusWindowBuckets = computeFocusWindowBuckets(
        validHistory,
        bestFocusWindow.bestWindow,
        todayDate,
        args.lookbackDays,
      );

      const cycleSpan = targetCycle ? getCycleSpan(targetCycle) : null;
      const cycleBreakdown = targetCycle
        ? computeFocusBreakdown({
            cycleId: targetCycle.id,
            objectives: [...state.objectives],
            keyResults: [...state.keyResults],
            tasks: [...state.tasks],
            history: validHistory,
            startDate: cycleSpan?.start,
            endDate: cycleSpan?.end,
            todayISO,
          })
        : null;

      return {
        exists,
        dataPath,
        ...(message ? { message } : {}),
        today: {
          date: todayISO,
          completedPomodoros: todaySessions,
          totalFocusMinutes: todayMinutes,
          dailyBudget,
          percentOfGoal,
        },
        streak,
        lookback: {
          lookbackDays: args.lookbackDays,
          windowStart,
          windowEnd: todayISO,
          totalSessions,
          totalMinutes,
          activeDays,
          avgSessionsPerActiveDay: activeDays > 0 ? Math.round((totalSessions / activeDays) * 10) / 10 : 0,
          daily: lookbackDaysData,
          bestFocusWindow,
          focusWindowBuckets,
        },
        cycleBreakdown: targetCycle && cycleBreakdown
          ? {
              cycle: {
                ...summarizeCycleHeader(targetCycle),
                span: cycleSpan ? { start: cycleSpan.start, end: cycleSpan.end } : null,
              },
              objectiveBreakdown: cycleBreakdown.objectiveBreakdown
                .slice(0, MAX_OBJECTIVES)
                .map((item) => ({ ...item, title: capText(item.title, CAP_TITLE) })),
              objectiveCount: cycleBreakdown.objectiveBreakdown.length,
              unlinkedCount: cycleBreakdown.unlinkedCount,
              totalPeriodSessions: cycleBreakdown.totalPeriodSessions,
              dormantObjective: cycleBreakdown.dormantObjective
                ? {
                    ...cycleBreakdown.dormantObjective,
                    title: capText(cycleBreakdown.dormantObjective.title, CAP_TITLE),
                  }
                : null,
            }
          : null,
      };
    }),
  );

  server.registerTool(
    'analytics_get_cycle_pace',
    {
      title: 'Get Cycle Pace & Trajectory',
      description:
        'Returns cycle pace diagnostics (Pace marker, rollup %, objectives & KRs paceStatus/landing, worst-objective callout, unlinked sessions, and WhyRows + Trajectory for the selected/worst entity).',
      inputSchema: {
        cycleId: idSchema.optional(),
        targetId: idSchema.optional().describe('Optional objective or key result ID within the cycle'),
        today: isoDateSchema.optional().describe('Optional local date override (YYYY-MM-DD)'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withReadState(({ exists, dataPath, message, state }, args) => {
      const { todayISO, todayDate } = resolveToday(args.today);
      const targetCycle = resolvePlanCycle(state, todayDate, args.cycleId);

      if (!targetCycle) {
        if (args.targetId !== undefined) {
          throw new ToolInputError(`Target "${args.targetId}" not found: no OKR cycle exists`);
        }
        return {
          exists,
          dataPath,
          ...(message ? { message } : {}),
          today: todayISO,
          cycle: null,
          objectives: [],
          totalObjectives: 0,
          truncated: false,
          callout: null,
          unlinkedSessionsLastWeek: null,
          selectedTarget: null,
        };
      }

      const cycleObjs = state.objectives
        .filter((o) => o.cycleId === targetCycle.id)
        .sort((a, b) => a.order - b.order);
      const objOrder = new Map(cycleObjs.map((o, idx) => [o.id, idx]));
      const cycleKrs = state.keyResults
        .filter((kr) => objOrder.has(kr.objectiveId))
        .sort((a, b) => {
          const oa = objOrder.get(a.objectiveId) ?? 0;
          const ob = objOrder.get(b.objectiveId) ?? 0;
          return oa !== ob ? oa - ob : a.order - b.order;
        });

      const ctx = buildPaceCtx(state);
      const snapshot = computeCyclePaceSnapshot(targetCycle, cycleObjs, cycleKrs, ctx, todayISO);
      const krById = indexById(cycleKrs);

      const worstObjective = snapshot.span && snapshot.objectives.length > 0
        ? pickWorst(snapshot.objectives.map((o) => ({
            kind: 'objective' as const,
            id: o.id,
            objectiveId: o.id,
            progressPct: o.pct,
            landing: o.landing,
          })))
        : null;
      const worstObjSummary = worstObjective
        ? snapshot.objectives.find((o) => o.id === worstObjective.id)
        : undefined;
      const callout = worstObjective && worstObjSummary
        && worstObjSummary.paceStatus !== 'on_pace'
        && worstObjSummary.paceStatus !== 'ahead_of_pace'
        ? {
            objectiveId: worstObjSummary.id,
            title: capText(worstObjSummary.title, CAP_TITLE),
            movedPct: worstObjSummary.pct,
            landing: worstObjective.landing,
            paceStatus: worstObjSummary.paceStatus,
          }
        : null;

      const unlinkedSessionsLastWeek = snapshot.span
        ? countUnlinkedSessionsLastWeek(snapshot.span, ctx, todayISO)
        : null;

      let selectedTarget: ReturnType<typeof buildSelectedTarget> | null = null;

      if (args.targetId) {
        const matchedKr = krById.get(args.targetId);
        const matchedObj = cycleObjs.find((o) => o.id === args.targetId);
        if (!matchedKr && !matchedObj) {
          throw new ToolInputError(
            `Target "${args.targetId}" does not belong to cycle "${targetCycle.id}"`,
          );
        }
        const entity = matchedKr
          ? { kind: 'kr' as const, kr: matchedKr }
          : { kind: 'objective' as const, krs: cycleKrs.filter((k) => k.objectiveId === matchedObj!.id) };
        const status = matchedKr
          ? getPaceStatus(snapshot.krPctById.get(matchedKr.id) ?? 0, snapshot.markerPct)
          : snapshot.objectives.find((o) => o.id === matchedObj!.id)?.paceStatus ?? null;
        selectedTarget = buildSelectedTarget(
          matchedKr ? 'kr' : 'objective',
          matchedKr ? matchedKr.id : matchedObj!.id,
          matchedKr ? matchedKr.title : matchedObj!.title,
          status,
          entity,
          targetCycle,
          snapshot.span,
          snapshot.closed,
          ctx,
          todayISO,
        );
      } else if (snapshot.span && cycleObjs.length > 0) {
        const worstKr = pickWorst(cycleKrs.map((kr) => ({
          kind: 'kr' as const,
          id: kr.id,
          objectiveId: kr.objectiveId,
          progressPct: snapshot.krPctById.get(kr.id) ?? 0,
          landing: getProjectedLanding(
            snapshot.krPctById.get(kr.id) ?? 0,
            snapshot.markerPct,
            snapshot.closed,
          ),
        })));
        const chosenKr = worstKr ? krById.get(worstKr.id) : cycleKrs[0];
        if (chosenKr) {
          selectedTarget = buildSelectedTarget(
            'kr',
            chosenKr.id,
            chosenKr.title,
            getPaceStatus(snapshot.krPctById.get(chosenKr.id) ?? 0, snapshot.markerPct),
            { kind: 'kr', kr: chosenKr },
            targetCycle,
            snapshot.span,
            snapshot.closed,
            ctx,
            todayISO,
          );
        } else {
          const fallbackObj = cycleObjs[0];
          selectedTarget = buildSelectedTarget(
            'objective',
            fallbackObj.id,
            fallbackObj.title,
            snapshot.objectives[0]?.paceStatus ?? null,
            { kind: 'objective', krs: [] },
            targetCycle,
            snapshot.span,
            snapshot.closed,
            ctx,
            todayISO,
          );
        }
      }

      const objectives = snapshot.objectives.slice(0, MAX_OBJECTIVES).map((o) => ({
        ...o,
        title: capText(o.title, CAP_TITLE),
        krs: o.krs.slice(0, MAX_KRS_PER_OBJ).map((kr) => ({
          ...kr,
          title: capText(kr.title, CAP_TITLE),
          completionMode: krById.get(kr.id)?.completionMode ?? 'manual',
          confidence: krById.get(kr.id)?.confidence ?? 'not_set',
        })),
      }));

      return {
        exists,
        dataPath,
        ...(message ? { message } : {}),
        today: todayISO,
        cycle: {
          ...summarizeCycleHeader(targetCycle),
          span: snapshot.span ? { start: snapshot.span.start, end: snapshot.span.end, totalWeeks: snapshot.span.totalWeeks } : null,
          markerPct: snapshot.markerPct,
          closed: snapshot.closed,
          rollupPct: snapshot.rollupPct,
          krCount: snapshot.krCount,
        },
        totalObjectives: snapshot.objectives.length,
        truncated: snapshot.objectives.length > MAX_OBJECTIVES,
        objectives,
        callout,
        unlinkedSessionsLastWeek,
        selectedTarget,
      };
    }),
  );

  server.registerTool(
    'analytics_list_weekly_reviews',
    {
      title: 'List Weekly Reviews by Cycle',
      description:
        'Lists weekly review status across cycles (matching CycleWeekPicker: reviewed, draft, or none for finished and current weeks) with scored counts and completed One change commitments.',
      inputSchema: {
        cycleId: idSchema.optional(),
        includeCyclesWithoutFinishedWeeks: z.boolean().default(false),
        today: isoDateSchema.optional().describe('Optional local date override (YYYY-MM-DD)'),
        limit: z.number().int().min(1).max(50).default(24),
        offset: z.number().int().min(0).max(1_000).default(0),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withReadState(({ exists, dataPath, message, state }, args) => {
      const { todayISO } = resolveToday(args.today);
      const explicitCycle = requireCycleIfGiven(state.cycles, args.cycleId);
      const targetCycles = sortCyclesNewestFirst(explicitCycle ? [explicitCycle] : state.cycles);

      const primaryByMonth = new Map<string, string | null>();
      const primaryCycleIdFor = (cyc: OKRCycle): string | null => {
        const key = `${cyc.year}-${cyc.month}`;
        if (!primaryByMonth.has(key)) {
          primaryByMonth.set(key, pickMonthCycle(state.cycles, cyc.month, cyc.year, state.objectives)?.id ?? null);
        }
        return primaryByMonth.get(key) ?? null;
      };

      const filtered = targetCycles
        .map((cycle) => {
          const mondays = getExclusiveCycleMondays(cycle);
          const objIds = new Set(state.objectives.filter((o) => o.cycleId === cycle.id).map((o) => o.id));
          const cycleKrs = state.keyResults.filter((kr) => objIds.has(kr.objectiveId));

          const weeks = mondays.map((monday, idx) => {
            const weekEnd = weekEndOf(monday);
            const finished = isFinishedWeek(monday, todayISO);
            const reviewState = weekReviewState(state.reviews, monday);
            const rev = findReviewForWeek(state.reviews, monday);
            const oneChangeRaw = reviewState === 'reviewed'
              ? rev?.prompts?.find((p) => p.type === 'one_change' && p.answer.trim())?.answer.trim() ?? null
              : null;

            return {
              weekIndex: idx + 1,
              weekStart: monday,
              weekEnd,
              isFinishedWeek: finished,
              isCurrentWeek: monday <= todayISO && todayISO <= weekEnd,
              reviewState,
              reviewId: rev?.id ?? null,
              reviewCycleId: rev?.cycleId ?? null,
              completedAt: rev?.completedAt ?? null,
              scoredCount: rev ? countScoredEntries(rev, cycleKrs) : 0,
              totalKrsInCycle: cycleKrs.length,
              oneChange: oneChangeRaw ? capText(oneChangeRaw, CAP_ONE_CHANGE) : null,
            };
          });

          const hasFinishedWeek = weeks.some((w) => w.isFinishedWeek);
          const reviewedCount = weeks.filter((w) => w.reviewState === 'reviewed').length;
          return {
            cycle: summarizeCycleHeader(cycle)!,
            isPrimaryCycle: primaryCycleIdFor(cycle) === cycle.id,
            hasFinishedWeek,
            reviewedCount,
            totalWeeks: weeks.length,
            weeks,
          };
        })
        .filter((row) => args.includeCyclesWithoutFinishedWeeks || row.hasFinishedWeek || explicitCycle !== null);

      const total = filtered.length;
      const cycles = filtered.slice(args.offset, args.offset + args.limit);
      const hasMore = args.offset + cycles.length < total;

      return {
        exists,
        dataPath,
        ...(message ? { message } : {}),
        today: todayISO,
        total,
        offset: args.offset,
        limit: args.limit,
        hasMore,
        nextOffset: hasMore ? args.offset + cycles.length : null,
        cycles,
      };
    }),
  );

  server.registerTool(
    'analytics_get_week_review_context',
    {
      title: 'Get Weekly Review Context',
      description:
        'Returns full read-only Weekly review context for a Monday weekStart (default: last finished week): Week at a glance, KR moves, unlinked sessions, at-risk streaks, suggested Reflect prompts, previous One change commitment, and existing draft/completed review (with live derived KR refresh for drafts).',
      inputSchema: {
        weekStart: mondayIsoDateSchema.optional().describe('Monday YYYY-MM-DD; defaults to last finished week'),
        cycleId: idSchema.optional(),
        today: isoDateSchema.optional().describe('Optional local date override (YYYY-MM-DD)'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withReadState(({ exists, dataPath, message, state }, args) => {
      const { todayISO } = resolveToday(args.today);
      const weekStart = args.weekStart ?? addDaysStr(weekStartOf(todayISO), -7);
      assertMonday(weekStart, 'weekStart');

      const explicitCycle = requireCycleIfGiven(state.cycles, args.cycleId);
      if (explicitCycle && !getExclusiveCycleMondays(explicitCycle).includes(weekStart)) {
        throw new ToolInputError(
          `weekStart "${weekStart}" does not belong to cycle "${explicitCycle.id}"`,
        );
      }

      const weekEnd = weekEndOf(weekStart);
      const finished = isFinishedWeek(weekStart, todayISO);
      const resolvedCycle = explicitCycle ?? (() => {
        const { month, year } = getExclusiveCycleForDate(parseDateKey(weekStart));
        return pickMonthCycle(state.cycles, month, year, state.objectives);
      })();

      if (!resolvedCycle) {
        return {
          exists,
          dataPath,
          ...(message ? { message } : {}),
          today: todayISO,
          weekStart,
          weekEnd,
          isFinishedWeek: finished,
          eligible: false,
          cycle: null,
          reviewStatus: 'none' as const,
          note: 'No OKR cycle exists for the month holding this week.',
        };
      }

      const cycleObjs = state.objectives.filter((o) => o.cycleId === resolvedCycle.id);
      const objIds = new Set(cycleObjs.map((o) => o.id));
      const cycleKrs = state.keyResults.filter((kr) => objIds.has(kr.objectiveId));
      const eligible = cycleKrs.some((kr) => !kr.createdAt || toLocalDateKey(kr.createdAt) <= weekStart);

      const input: ReviewInsightsInput = {
        weekStart,
        weekEnd,
        todayStr: todayISO,
        cycleId: resolvedCycle.id,
        tasks: [...state.tasks],
        history: [...state.history],
        habits: [...state.habits],
        keyResults: [...state.keyResults],
        objectives: [...state.objectives],
        cycles: [...state.cycles],
        reviews: [...state.reviews],
        focusDurationMinutes: state.settings.focusDuration,
      };

      const weekGlance = computeWeekGlance(input);
      const krMovesRaw = computeKrMoves(input);
      const krMoves = {
        moves: krMovesRaw.moves.slice(0, MAX_ENTRIES).map((m) => ({
          ...m,
          title: capText(m.title, CAP_TITLE),
        })),
        othersNoSessions: krMovesRaw.othersNoSessions,
      };
      const unlinkedSummary = countWeekSessions(input);
      const atRiskMap = computeAtRiskStreaks([...state.reviews], weekStart);
      const krById = indexById(state.keyResults);
      const atRiskStreaks = [...atRiskMap.entries()]
        .slice(0, MAX_AT_RISK)
        .map(([keyResultId, consecutiveWeeks]) => ({
          keyResultId,
          title: capText(krById.get(keyResultId)?.title ?? 'Unknown key result', CAP_TITLE),
          consecutiveWeeks,
        }));
      const suggestedReflectPrompts = buildReflectPrompts(input)
        .slice(0, MAX_PROMPTS)
        .map((p) => ({
          ...p,
          text: capText(p.text, CAP_TITLE),
        }));
      const prevOneChangeRaw = commitmentForWeek(state.reviews, weekStart);

      const reviewStatus = weekReviewState(state.reviews, weekStart);
      const existingRaw = findReviewForWeek(state.reviews, weekStart);
      const previousSunday = addDaysStr(weekStart, -1);

      let existingReview: Record<string, unknown> | null = null;
      let hasStaleDerivedEntries = false;

      if (existingRaw) {
        const draft = isDraftReview(existingRaw);
        const entries = existingRaw.entries.map((entry) => {
          const kr = krById.get(entry.keyResultId);
          if (kr && kr.completionMode !== 'manual') {
            const livePrev = getEffectiveCurrentValueAsOf(
              kr,
              input.tasks,
              input.history,
              previousSunday,
              input.focusDurationMinutes,
              input.habits,
              input.objectives,
              input.cycles,
            );
            const liveCurr = getEffectiveCurrentValueAsOf(
              kr,
              input.tasks,
              input.history,
              weekEnd,
              input.focusDurationMinutes,
              input.habits,
              input.objectives,
              input.cycles,
            );
            if (entry.previousValue !== livePrev || entry.currentValue !== liveCurr) {
              hasStaleDerivedEntries = true;
            }
            if (draft) {
              return formatReviewEntry(entry, { previousValue: livePrev, currentValue: liveCurr });
            }
          }
          return formatReviewEntry(entry);
        });

        existingReview = formatReviewSummary(existingRaw, entries);
      }

      return {
        exists,
        dataPath,
        ...(message ? { message } : {}),
        today: todayISO,
        weekStart,
        weekEnd,
        isFinishedWeek: finished,
        eligible,
        cycle: summarizeCycleHeader(resolvedCycle),
        reviewStatus,
        hasStaleDerivedEntries,
        previousWeekOneChange: prevOneChangeRaw ? capText(prevOneChangeRaw, CAP_ONE_CHANGE) : null,
        weekGlance,
        krMoves,
        unlinkedSummary,
        atRiskStreaks,
        suggestedReflectPrompts,
        existingReview,
      };
    }),
  );
}
