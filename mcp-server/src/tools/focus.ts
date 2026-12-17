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
  BridgeHttpError,
  BridgeUnavailableError,
  callBridgeReadFocus,
} from '../bridge-client';
import {
  CAP_ONE_CHANGE,
  CAP_SHORT,
  CAP_TITLE,
  DELETE_ANNOTATIONS,
  READ_ONLY_ANNOTATIONS,
  ToolInputError,
  WRITE_ANNOTATIONS,
  WRITE_CAPS,
  assertMonday,
  buildPaceCtx,
  capText,
  deleteConfirmSchema,
  errorResult,
  idSchema,
  idempotencyKeySchema,
  indexById,
  isoDateSchema,
  jsonResult,
  mondayIsoDateSchema,
  resolveLastWeekReviewSummary,
  resolveToday,
  summarizeCycleHeader,
  withReadState,
  withWriteBridge,
} from './common';

const MAX_LINKED_ACTIVE_KRS = 50;

export function registerFocusTools(server: McpServer): void {
  const diskDayPlanHandler = withReadState(({ exists, message, state }, args: { today?: string }) => {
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
  });

  server.registerTool(
    'focus_get_day_plan',
    {
      title: 'Get Focus Day Plan',
      description:
        'Returns the Day plan (NOW task, Up Next queue, daily Pomodoro budget, today cycle, active One change commitment, and last week review status). Uses the live myOKR desktop bridge (TodayPlan + Active Task) when open, and falls back to disk_ranked when closed.',
      inputSchema: {
        today: isoDateSchema.optional().describe('Optional local date override (YYYY-MM-DD)'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const useLiveBridge = args.today === undefined || args.today === getLocalDateString();
      if (useLiveBridge) {
        try {
          const live = await callBridgeReadFocus();
          return jsonResult(live);
        } catch (err) {
          const recoverable = err instanceof BridgeUnavailableError
            || (err instanceof BridgeHttpError && (err.status === 503 || err.code === 'WEBVIEW_NOT_READY'));
          if (!recoverable) {
            return errorResult(err instanceof Error ? err.message : String(err));
          }
        }
      }
      return diskDayPlanHandler(args);
    },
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
    withReadState(({ exists, message, state }, args) => {
      const { todayISO, todayDate } = resolveToday(args.today);
      const weekStart = args.weekStart ?? getLocalDateString(getMondayOf(todayDate));
      if (args.weekStart) {
        assertMonday(args.weekStart, 'weekStart');
      }

      const matrix = buildHabitWeekMatrix(state.habits, weekStart, todayISO);
      const analytics = buildHabitAnalytics(state.habits, todayISO, args.windowDays);

      const matrixById = new Map(matrix.rows.map((r) => [r.habitId, r]));
      const perHabitById = new Map(analytics.perHabit.map((p) => [p.habitId, p]));
      const objById = indexById(state.objectives);
      const cycleById = indexById(state.cycles);

      const todayCycle = resolveTodayCycle(state.cycles, state.objectives, todayISO);
      const refMonth = todayCycle ? { month: todayCycle.month, year: todayCycle.year } : todayCycleMonth(todayISO);
      const refMonthKey = refMonth.year * 12 + refMonth.month;

      const filtered = args.status === 'all'
        ? state.habits
        : state.habits.filter((h) => h.status === args.status);

      const items = filtered.slice(0, args.limit).map((habit) => {
        const streaks = computeHabitStreaks(habit.ticks, todayISO);
        const ticksUpToToday = habit.ticks.filter((t) => t <= todayISO);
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
          totalTicks: ticksUpToToday.length,
          lastTickDate: ticksUpToToday[ticksUpToToday.length - 1] ?? null,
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

  server.registerTool(
    'focus_update_day_plan',
    {
      title: 'Update Focus Day Plan',
      description:
        'Updates today’s manual Focus plan queue (set_plan, pin_first, add_tasks, skip_tasks, or reset_auto) inside the open myOKR desktop app, preserving running focus tasks unless respectRunningFocus is false.',
      inputSchema: {
        action: z.enum(['set_plan', 'pin_first', 'add_tasks', 'skip_tasks', 'reset_auto']).default('set_plan'),
        taskIds: z.array(idSchema).max(WRITE_CAPS.MAX_DAY_PLAN_IDS).optional(),
        skippedIds: z.array(idSchema).max(WRITE_CAPS.MAX_DAY_PLAN_IDS).optional(),
        lockSelection: z.boolean().default(false),
        respectRunningFocus: z.boolean().default(true),
        today: isoDateSchema.optional().describe('Optional local date (YYYY-MM-DD)'),
        confirm: z
          .boolean()
          .optional()
          .describe('Must be true when action is "reset_auto" (requires AI delete permission).'),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge('focus_update_day_plan', (args) => {
      if (args.today !== undefined) {
        const localToday = getLocalDateString();
        if (args.today !== localToday) {
          throw new ToolInputError(
            `focus_update_day_plan only supports today's local date (${localToday}); received "${args.today}".`,
          );
        }
      }
      if (args.action === 'reset_auto' && args.confirm !== true) {
        throw new ToolInputError('action="reset_auto" requires confirm: true.');
      }
      if ((args.action === 'pin_first' || args.action === 'add_tasks') && (!args.taskIds || args.taskIds.length === 0)) {
        throw new ToolInputError(`action="${args.action}" requires non-empty taskIds.`);
      }
      if (args.action === 'skip_tasks' && !args.taskIds?.length && !args.skippedIds?.length) {
        throw new ToolInputError('action="skip_tasks" requires non-empty taskIds or skippedIds.');
      }
      if (args.action === 'set_plan' && args.taskIds === undefined && args.skippedIds === undefined) {
        throw new ToolInputError('action="set_plan" requires taskIds and/or skippedIds.');
      }
      if (args.action === 'set_plan' && args.taskIds !== undefined && args.taskIds.length === 0) {
        throw new ToolInputError(
          'action="set_plan" does not accept an empty taskIds array. Use action="reset_auto" with confirm: true to clear the manual Day plan.',
        );
      }
      const { idempotencyKey: _k, ...rest } = args;
      return rest;
    }),
  );

  server.registerTool(
    'focus_create_habit',
    {
      title: 'Create Habit',
      description: 'Creates a new daily habit in myOKR.',
      inputSchema: {
        name: z.string().trim().min(1, 'Habit name must not be empty').max(WRITE_CAPS.HABIT_NAME_MAX),
        id: idSchema.optional(),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge('focus_create_habit'),
  );

  server.registerTool(
    'focus_update_habit',
    {
      title: 'Update Habit',
      description: 'Updates a habit name and/or status (want_to_form, in_progress, formed).',
      inputSchema: {
        habitId: idSchema,
        name: z.string().trim().min(1).max(WRITE_CAPS.HABIT_NAME_MAX).optional(),
        status: z.enum(['want_to_form', 'in_progress', 'formed']).optional(),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge('focus_update_habit', (args) => {
      if (args.name === undefined && args.status === undefined) {
        throw new ToolInputError('Provide at least one of name or status.');
      }
      const { idempotencyKey: _k, ...rest } = args;
      return rest;
    }),
  );

  server.registerTool(
    'focus_set_habit_tick',
    {
      title: 'Set Habit Tick',
      description: 'Idempotently marks or clears a habit completion tick for a past or present date (rejects future dates).',
      inputSchema: {
        habitId: idSchema,
        date: isoDateSchema,
        ticked: z.boolean(),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: {
        ...WRITE_ANNOTATIONS,
        idempotentHint: true,
      },
    },
    withWriteBridge('focus_set_habit_tick'),
  );

  server.registerTool(
    'focus_delete_habit',
    {
      title: 'Delete Habit',
      description:
        'Deletes a habit and atomically converts any habit-linked Key Results back to manual mode preserving their tick count. Requires AI delete permission in Settings and confirm: true.',
      inputSchema: {
        habitId: idSchema,
        confirm: deleteConfirmSchema,
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: DELETE_ANNOTATIONS,
    },
    withWriteBridge('focus_delete_habit'),
  );
}
