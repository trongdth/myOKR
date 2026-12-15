import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getLocalDateString, getMondayOf } from '../../../src/lib/date-utils';
import { resolveTodayCycle, todayCycleMonth } from '../../../src/lib/month-cycle';
import {
  buildHabitAnalytics,
  buildHabitWeekMatrix,
  computeHabitStreaks,
} from '../../../src/lib/okr-pure';
import { computeCyclePaceSnapshot } from '../../../src/lib/pace';
import { weekStartOf } from '../../../src/lib/review-nudge';
import { commitmentForWeek } from '../../../src/lib/review-weeks';
import {
  buildTodayList,
  getCompletedPomodorosToday,
  getDailyPomodoroBudget,
  getEffectiveTaskShare,
  getWhyReasons,
  remainingPomodoros,
  todaysSlice,
  type ScoredTask,
} from '../../../src/lib/today-focus-pure';
import {
  CAP_ONE_CHANGE,
  CAP_SHORT,
  CAP_TITLE,
  READ_ONLY_ANNOTATIONS,
  assertMonday,
  buildPaceCtx,
  capText,
  indexById,
  isoDateSchema,
  mondayIsoDateSchema,
  resolveLastWeekReviewSummary,
  resolveToday,
  summarizeCycleHeader,
  withReadState,
} from './common';

const MAX_LINKED_ACTIVE_KRS = 50;

export function registerFocusTools(server: McpServer): void {
  server.registerTool(
    'focus_get_day_plan',
    {
      title: 'Get Focus Day Plan',
      description:
        'Returns the deterministic disk-ranked Day plan (NOW task, Up Next queue, daily Pomodoro budget, today cycle, active One change commitment, and last week review status).',
      inputSchema: {
        today: isoDateSchema.optional().describe('Optional local date override (YYYY-MM-DD)'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withReadState(({ exists, dataPath, message, state }, args) => {
      const { todayISO, todayDate } = resolveToday(args.today);
      const todayCycle = resolveTodayCycle(state.cycles, state.objectives, todayISO);
      const paceSnapshot = computeCyclePaceSnapshot(
        todayCycle,
        state.objectives,
        state.keyResults,
        buildPaceCtx(state),
        todayISO,
      );

      const completedToday = getCompletedPomodorosToday([...state.history], todayDate);
      const dailyBudget = getDailyPomodoroBudget(state.settings);
      const remainingBudget = Math.max(0, dailyBudget - completedToday);
      const shareCap = getEffectiveTaskShare(dailyBudget, completedToday);

      const { picked, overflowCount } = buildTodayList(
        [...state.tasks],
        [...state.keyResults],
        state.settings,
        null,
        { completedToday, krPaceMap: paceSnapshot.krPaceMap, now: todayDate },
      );

      const krById = indexById(state.keyResults);
      const objById = indexById(state.objectives);

      const mapScored = (task: ScoredTask) => {
        const kr = task.keyResultId ? krById.get(task.keyResultId) : undefined;
        const obj = kr ? objById.get(kr.objectiveId) : undefined;
        return {
          id: task.id,
          title: capText(task.title, CAP_TITLE),
          category: task.category ?? null,
          bucket: task.bucket ?? 'backlog',
          dueDate: task.dueDate ?? null,
          estimatedPomodoros: task.estimatedPomodoros,
          completedPomodoros: task.completedPomodoros,
          remainingPomodoros: remainingPomodoros(task),
          todaysSlice: todaysSlice(task, shareCap),
          score: task._score.total,
          whyReasons: getWhyReasons(task._score),
          dueSummary: task._score.dueSummary,
          keyResultId: task.keyResultId ?? null,
          keyResultOrphan: Boolean(task.keyResultId && !kr),
          keyResultTitle: kr ? capText(kr.title, CAP_TITLE) : null,
          objectiveTitle: obj ? capText(obj.title, CAP_TITLE) : null,
        };
      };

      const totalOpenTasks = state.tasks.filter((t) => !t.isCompleted).length;
      const excludedDeleteCount = state.tasks.filter((t) => !t.isCompleted && t.category === 'delete').length;
      const rawCommitment = commitmentForWeek(state.reviews, weekStartOf(todayISO));

      return {
        exists,
        dataPath,
        ...(message ? { message } : {}),
        source: 'disk_ranked',
        note: 'Manual TodayPlan reordering/skips, live timer Active Task (myokr_timer_state), prompt snoozes, and oneChangeHiddenWeek live in desktop localStorage and are excluded in disk-only mode.',
        today: todayISO,
        todayCycle: todayCycle
          ? {
              ...summarizeCycleHeader(todayCycle),
              markerPct: paceSnapshot.markerPct,
              rollupPct: paceSnapshot.rollupPct,
              closed: paceSnapshot.closed,
            }
          : null,
        dailyBudget,
        completedToday,
        remainingBudget,
        nowTask: picked[0] ? mapScored(picked[0]) : null,
        upNext: picked.slice(1).map(mapScored),
        overflowCount,
        totalOpenTasks,
        excludedDeleteCount,
        oneChangeCommitment: rawCommitment ? capText(rawCommitment, CAP_ONE_CHANGE) : null,
        lastWeekReviewStatus: resolveLastWeekReviewSummary(state, todayISO),
      };
    }),
  );

  server.registerTool(
    'focus_list_habits',
    {
      title: 'List Focus Habits',
      description:
        'Lists habits with streaks, the Monday–Sunday weekly tick matrix, rolling consistency analytics, and linked habit key results.',
      inputSchema: {
        status: z.enum(['want_to_form', 'in_progress', 'formed', 'all']).default('all'),
        weekStart: mondayIsoDateSchema.optional().describe('Monday YYYY-MM-DD; defaults to the week of today'),
        windowDays: z.number().int().min(1).max(90).default(30),
        today: isoDateSchema.optional().describe('Optional local date override (YYYY-MM-DD)'),
        limit: z.number().int().min(1).max(100).default(50),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withReadState(({ exists, dataPath, message, state }, args) => {
      const { todayISO, todayDate } = resolveToday(args.today);
      const weekStart = args.weekStart ?? getLocalDateString(getMondayOf(todayDate));
      if (args.weekStart) {
        assertMonday(args.weekStart, 'weekStart');
      }

      // Clamp ticks up to `todayISO` consistently across cells, counts, streaks, and analytics.
      const habitsUpToToday = state.habits.map((h) => ({
        ...h,
        ticks: h.ticks.filter((t) => t <= todayISO),
      }));
      const matrix = buildHabitWeekMatrix(habitsUpToToday, weekStart, todayISO);
      const analytics = buildHabitAnalytics(habitsUpToToday, todayISO, args.windowDays);

      const matrixById = new Map(matrix.rows.map((r) => [r.habitId, r]));
      const perHabitById = new Map(analytics.perHabit.map((p) => [p.habitId, p]));
      const objById = indexById(state.objectives);
      const cycleById = indexById(state.cycles);

      const todayCycle = resolveTodayCycle(state.cycles, state.objectives, todayISO);
      const refMonth = todayCycle ? { month: todayCycle.month, year: todayCycle.year } : todayCycleMonth(todayISO);
      const refMonthKey = refMonth.year * 12 + refMonth.month;

      const filtered = args.status === 'all'
        ? habitsUpToToday
        : habitsUpToToday.filter((h) => h.status === args.status);

      const items = filtered.slice(0, args.limit).map((habit) => {
        const streaks = computeHabitStreaks(habit.ticks);
        const weekRow = matrixById.get(habit.id);
        const perHabit = perHabitById.get(habit.id);
        const linkedHabitKrs = state.keyResults.filter(
          (kr) => kr.completionMode === 'habit' && kr.habitId === habit.id,
        );
        const activeCycleKrsAll = linkedHabitKrs.filter(
          (kr) => todayCycle && objById.get(kr.objectiveId)?.cycleId === todayCycle.id,
        );
        const linkedActiveCycleKrs = activeCycleKrsAll
          .slice(0, MAX_LINKED_ACTIVE_KRS)
          .map((kr) => ({ id: kr.id, title: capText(kr.title, CAP_TITLE), targetValue: kr.targetValue }));
        const linkedHistoricalKrCount = linkedHabitKrs.filter((kr) => {
          const cid = objById.get(kr.objectiveId)?.cycleId;
          const cyc = cid ? cycleById.get(cid) : undefined;
          return cyc !== undefined && (cyc.year * 12 + cyc.month) < refMonthKey;
        }).length;

        return {
          id: habit.id,
          name: capText(habit.name, CAP_SHORT),
          status: habit.status,
          currentStreak: streaks.current,
          bestStreak: streaks.best,
          ticksInWeek: weekRow?.ticksInWeek ?? 0,
          totalTicks: habit.ticks.length,
          lastTickDate: habit.ticks[habit.ticks.length - 1] ?? null,
          weekCells: weekRow?.cells ?? [],
          windowStats: perHabit
            ? { completed: perHabit.completed, scheduled: perHabit.scheduled, rate: perHabit.rate }
            : null,
          linkedActiveCycleKrs,
          linkedActiveCycleKrCount: activeCycleKrsAll.length,
          linkedHistoricalKrCount,
        };
      });

      return {
        exists,
        dataPath,
        ...(message ? { message } : {}),
        today: todayISO,
        weekStart,
        totalMatching: filtered.length,
        truncated: filtered.length > args.limit,
        habits: items,
        weekMatrixSummary: {
          scope: 'all_habits',
          days: matrix.days,
          completed: matrix.completed,
          scheduled: matrix.scheduled,
        },
        analytics: {
          scope: 'all_habits',
          windowStart: analytics.windowStart,
          windowEnd: analytics.windowEnd,
          totalCompleted: analytics.totalCompleted,
          totalScheduled: analytics.totalScheduled,
          overallRate: analytics.overallRate,
          trend: analytics.trend,
          weakDay: analytics.weakDay,
          isEmpty: analytics.isEmpty,
        },
      };
    }),
  );
}
