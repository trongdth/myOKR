import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { OKRCycle, PomodoroTask } from '../../../src/lib/domain-types';
import { resolveTodayCycle } from '../../../src/lib/month-cycle';
import {
  buildKrCycleIdMap,
  buildKrCycleMap,
  computeTaskImportance,
  getEffectiveCurrentValue,
  isTaskInCycle,
} from '../../../src/lib/okr-pure';
import { computeCyclePaceSnapshot, getCycleSpan, isCycleClosed } from '../../../src/lib/pace';
import {
  CAP_TEXT,
  CAP_TITLE,
  CAP_UNIT,
  READ_ONLY_ANNOTATIONS,
  ToolInputError,
  buildPaceCtx,
  capText,
  idSchema,
  indexById,
  isoDateSchema,
  resolvePlanCycle,
  resolveToday,
  sortCyclesNewestFirst,
  summarizeCycleHeader,
  truncateText,
  withReadState,
} from './common';

const BUCKET_RANK: Record<string, number> = {
  today: 0,
  this_week: 1,
  backlog: 2,
};

const MAX_OBJECTIVES = 50;
const MAX_KRS_PER_OBJ = 100;

export function registerPlanTools(server: McpServer): void {
  server.registerTool(
    'plan_list_tasks',
    {
      title: 'List Plan Tasks',
      description:
        'Lists tasks from Plan (active, done, or all) with cycle/bucket/priority/KR/search filtering, pagination (max 100), and compact Notes previews.',
      inputSchema: {
        status: z.enum(['active', 'done', 'all']).default('active'),
        cycleId: idSchema.optional(),
        cycleScope: z.enum(['active_and_rolled_over', 'exact_cycle', 'all']).optional(),
        bucket: z.enum(['today', 'this_week', 'backlog']).optional(),
        category: z.enum(['do', 'decide', 'delegate', 'delete']).optional(),
        keyResultId: idSchema.optional(),
        search: z.string().max(200).optional(),
        today: isoDateSchema.optional().describe('Optional local date override (YYYY-MM-DD)'),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).max(10_000).default(0),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withReadState(({ exists, dataPath, message, state }, args) => {
      if (args.cycleId !== undefined && args.cycleScope === 'all') {
        throw new ToolInputError('Cannot combine explicit cycleId with cycleScope="all"');
      }

      const { todayISO, todayDate } = resolveToday(args.today);
      const targetCycle: OKRCycle | null = resolvePlanCycle(state, todayDate, args.cycleId);

      const krById = indexById(state.keyResults);
      if (
        args.keyResultId !== undefined
        && !krById.has(args.keyResultId)
        && !state.tasks.some((t) => t.keyResultId === args.keyResultId)
      ) {
        throw new ToolInputError(`Key result not found: ${args.keyResultId}`);
      }

      const effectiveScope = args.cycleScope ?? (
        args.cycleId !== undefined
          ? 'exact_cycle'
          : (args.status === 'done' || args.keyResultId !== undefined)
            ? 'all'
            : 'active_and_rolled_over'
      );

      const objById = indexById(state.objectives);
      const krCycleMap = buildKrCycleMap(state.keyResults, state.objectives, state.cycles);
      const krCycleIdMap = buildKrCycleIdMap(state.keyResults, state.objectives);

      const searchQuery = args.search?.trim().toLowerCase() ?? '';

      const filtered = state.tasks.filter((task) => {
        if (args.status === 'active' && task.isCompleted) return false;
        if (args.status === 'done' && !task.isCompleted) return false;

        if (effectiveScope === 'exact_cycle') {
          if (!targetCycle) return false;
          const taskCycleId = task.keyResultId ? krCycleIdMap.get(task.keyResultId) : undefined;
          if (taskCycleId !== targetCycle.id) return false;
        } else if (effectiveScope === 'active_and_rolled_over') {
          const krCyc = task.keyResultId ? krCycleMap.get(task.keyResultId) : undefined;
          if (!isTaskInCycle(task, krCyc, targetCycle)) return false;
        }

        if (args.bucket && (task.bucket ?? 'backlog') !== args.bucket) return false;
        if (args.category && task.category !== args.category) return false;
        if (args.keyResultId && task.keyResultId !== args.keyResultId) return false;

        if (searchQuery) {
          const inTitle = task.title.toLowerCase().includes(searchQuery);
          const inNotes = (task.description ?? '').toLowerCase().includes(searchQuery);
          const inTodos = (task.todos ?? []).some((td) => td.text.toLowerCase().includes(searchQuery));
          const inComments = (task.comments ?? []).some((cm) => cm.text.toLowerCase().includes(searchQuery));
          if (!inTitle && !inNotes && !inTodos && !inComments) return false;
        }
        return true;
      });

      const importanceById = new Map<string, number>();
      for (const t of filtered) {
        importanceById.set(
          t.id,
          computeTaskImportance(t, { krById, nowDate: todayDate }),
        );
      }

      const compareActive = (a: PomodoroTask, b: PomodoroTask): number => {
        const ba = BUCKET_RANK[a.bucket ?? 'backlog'] ?? 2;
        const bb = BUCKET_RANK[b.bucket ?? 'backlog'] ?? 2;
        if (ba !== bb) return ba - bb;
        const ia = importanceById.get(a.id) ?? 0;
        const ib = importanceById.get(b.id) ?? 0;
        if (ib !== ia) return ib - ia;
        const da = a.dueDate ?? '9999-99-99';
        const db = b.dueDate ?? '9999-99-99';
        if (da !== db) return da.localeCompare(db);
        return a.createdAt.localeCompare(b.createdAt);
      };

      const compareDone = (a: PomodoroTask, b: PomodoroTask): number => {
        const ta = a.completedAt || a.updatedAt || a.createdAt;
        const tb = b.completedAt || b.updatedAt || b.createdAt;
        return tb.localeCompare(ta);
      };

      const sorted = filtered.slice().sort((a, b) => {
        if (args.status === 'active') return compareActive(a, b);
        if (args.status === 'done') return compareDone(a, b);
        if (a.isCompleted !== b.isCompleted) return a.isCompleted ? 1 : -1;
        return a.isCompleted ? compareDone(a, b) : compareActive(a, b);
      });

      const total = sorted.length;
      const page = sorted.slice(args.offset, args.offset + args.limit);
      const hasMore = args.offset + page.length < total;

      const items = page.map((task) => {
        const kr = task.keyResultId ? krById.get(task.keyResultId) : undefined;
        const obj = kr ? objById.get(kr.objectiveId) : undefined;
        const rawNotes = task.description ?? '';
        const preview = truncateText(rawNotes, 180);
        const todos = task.todos ?? [];

        return {
          id: task.id,
          title: capText(task.title, CAP_TITLE),
          isCompleted: task.isCompleted,
          bucket: task.bucket ?? 'backlog',
          category: task.category ?? null,
          dueDate: task.dueDate ?? null,
          estimatedPomodoros: task.estimatedPomodoros,
          completedPomodoros: task.completedPomodoros,
          importanceScore: Math.round((importanceById.get(task.id) ?? 0) * 100) / 100,
          keyResultId: task.keyResultId ?? null,
          keyResultOrphan: Boolean(task.keyResultId && !kr),
          keyResultTitle: kr ? capText(kr.title, CAP_TITLE) : null,
          objectiveId: obj?.id ?? null,
          objectiveTitle: obj ? capText(obj.title, CAP_TITLE) : null,
          cycleId: obj?.cycleId ?? null,
          todoCount: todos.length,
          completedTodoCount: todos.filter((td) => td.completed).length,
          commentCount: (task.comments ?? []).length,
          hasNotes: rawNotes.length > 0,
          notesLength: rawNotes.length,
          notesPreview: preview.text,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt ?? null,
          completedAt: task.completedAt ?? null,
        };
      });

      return {
        exists,
        dataPath,
        ...(message ? { message } : {}),
        today: todayISO,
        cycleScope: effectiveScope,
        targetCycle: summarizeCycleHeader(targetCycle),
        total,
        offset: args.offset,
        limit: args.limit,
        hasMore,
        nextOffset: hasMore ? args.offset + page.length : null,
        items,
      };
    }),
  );

  server.registerTool(
    'plan_get_task',
    {
      title: 'Get Task Detail',
      description:
        'Returns full details for a single task including capped Markdown Notes, sub-task todos, comments, and linked KR/Objective/Cycle metadata.',
      inputSchema: {
        taskId: idSchema,
        notesMaxChars: z.number().int().min(500).max(32_000).default(16_000),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withReadState(({ state }, args) => {
      const task = state.tasks.find((t) => t.id === args.taskId);
      if (!task) {
        throw new ToolInputError(`Task not found: ${args.taskId}`);
      }

      const kr = task.keyResultId ? state.keyResults.find((k) => k.id === task.keyResultId) : undefined;
      const obj = kr ? state.objectives.find((o) => o.id === kr.objectiveId) : undefined;
      const cycle = obj ? state.cycles.find((c) => c.id === obj.cycleId) : undefined;

      const notesRes = truncateText(task.description ?? '', args.notesMaxChars);
      const rawTodos = task.todos ?? [];
      const rawComments = task.comments ?? [];
      const maxItems = 200;

      return {
        id: task.id,
        title: capText(task.title, CAP_TITLE),
        isCompleted: task.isCompleted,
        bucket: task.bucket ?? 'backlog',
        category: task.category ?? null,
        dueDate: task.dueDate ?? null,
        estimatedPomodoros: task.estimatedPomodoros,
        completedPomodoros: task.completedPomodoros,
        notes: notesRes.text,
        notesLength: notesRes.length,
        notesTruncated: notesRes.truncated,
        todos: rawTodos.slice(0, maxItems).map((td) => ({
          id: td.id,
          text: capText(td.text, 300),
          completed: td.completed,
          createdAt: td.createdAt,
        })),
        todosTotal: rawTodos.length,
        todosTruncated: rawTodos.length > maxItems,
        comments: rawComments.slice(0, maxItems).map((cm) => ({
          id: cm.id,
          text: capText(cm.text, 500),
          createdAt: cm.createdAt,
        })),
        commentsTotal: rawComments.length,
        commentsTruncated: rawComments.length > maxItems,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt ?? null,
        completedAt: task.completedAt ?? null,
        keyResultId: task.keyResultId ?? null,
        keyResultOrphan: Boolean(task.keyResultId && !kr),
        keyResult: kr
          ? {
              id: kr.id,
              title: capText(kr.title, CAP_TITLE),
              completionMode: kr.completionMode,
              unit: capText(kr.unit, CAP_UNIT),
            }
          : null,
        objective: obj ? { id: obj.id, title: capText(obj.title, CAP_TITLE) } : null,
        cycle: summarizeCycleHeader(cycle ?? null),
      };
    }),
  );

  server.registerTool(
    'plan_list_cycles',
    {
      title: 'List OKR Cycles',
      description:
        'Lists OKR cycles newest-first with exclusive week spans, objective/KR counts, and flags showing both Plan/Progress current cycle (resolveCurrentCycle) and Day plan cycle (resolveTodayCycle).',
      inputSchema: {
        includeEmpty: z.boolean().default(true),
        today: isoDateSchema.optional().describe('Optional local date override (YYYY-MM-DD)'),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).max(10_000).default(0),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withReadState(({ exists, dataPath, message, state }, args) => {
      const { todayISO, todayDate } = resolveToday(args.today);
      const currentPlanCycle = resolvePlanCycle(state, todayDate);
      const todayFocusCycle = resolveTodayCycle(state.cycles, state.objectives, todayISO);

      const objCountByCycle = new Map<string, number>();
      const cycleByObjId = new Map<string, string>();
      for (const o of state.objectives) {
        objCountByCycle.set(o.cycleId, (objCountByCycle.get(o.cycleId) ?? 0) + 1);
        cycleByObjId.set(o.id, o.cycleId);
      }

      const krCountByCycle = new Map<string, number>();
      for (const kr of state.keyResults) {
        const cid = cycleByObjId.get(kr.objectiveId);
        if (cid) {
          krCountByCycle.set(cid, (krCountByCycle.get(cid) ?? 0) + 1);
        }
      }

      const filtered = sortCyclesNewestFirst(state.cycles)
        .map((cycle) => {
          const objectiveCount = objCountByCycle.get(cycle.id) ?? 0;
          const krCount = krCountByCycle.get(cycle.id) ?? 0;
          const span = getCycleSpan(cycle);
          return {
            ...summarizeCycleHeader(cycle)!,
            span: span ? { start: span.start, end: span.end, totalWeeks: span.totalWeeks } : null,
            isClosed: span ? isCycleClosed(span, todayISO) : false,
            objectiveCount,
            krCount,
            isCurrentPlanCycle: currentPlanCycle?.id === cycle.id,
            isTodayFocusCycle: todayFocusCycle?.id === cycle.id,
            createdAt: cycle.createdAt,
          };
        })
        .filter((c) => args.includeEmpty || c.objectiveCount > 0);

      const total = filtered.length;
      const cycles = filtered.slice(args.offset, args.offset + args.limit);
      const hasMore = args.offset + cycles.length < total;

      return {
        exists,
        dataPath,
        ...(message ? { message } : {}),
        today: todayISO,
        currentPlanCycleId: currentPlanCycle?.id ?? null,
        todayFocusCycleId: todayFocusCycle?.id ?? null,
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
    'plan_list_objectives',
    {
      title: 'List Cycle Objectives & Key Results',
      description:
        'Lists objectives and nested key results for a cycle (defaulting to resolveCurrentCycle) with Progress derived krValueAsOf (effectiveValue), live Plan UI value (planUiValue), paceStatus, Confidence, and linked open task counts.',
      inputSchema: {
        cycleId: idSchema.optional(),
        today: isoDateSchema.optional().describe('Optional local date override (YYYY-MM-DD)'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withReadState(({ exists, dataPath, message, state }, args) => {
      const { todayISO, todayDate } = resolveToday(args.today);
      const targetCycle = resolvePlanCycle(state, todayDate, args.cycleId);

      if (!targetCycle) {
        return {
          exists,
          dataPath,
          ...(message ? { message } : {}),
          today: todayISO,
          cycle: null,
          totalObjectives: 0,
          truncated: false,
          objectives: [],
        };
      }

      const cycleObjs = state.objectives
        .filter((o) => o.cycleId === targetCycle.id)
        .sort((a, b) => a.order - b.order);

      const paceCtx = buildPaceCtx(state);
      const snapshot = computeCyclePaceSnapshot(
        targetCycle,
        cycleObjs,
        state.keyResults,
        paceCtx,
        todayISO,
      );

      const objById = indexById(cycleObjs);
      const krById = indexById(state.keyResults);

      const openTaskCountByKr = new Map<string, number>();
      const totalTaskCountByKr = new Map<string, number>();
      for (const t of state.tasks) {
        if (!t.keyResultId) continue;
        totalTaskCountByKr.set(t.keyResultId, (totalTaskCountByKr.get(t.keyResultId) ?? 0) + 1);
        if (!t.isCompleted) {
          openTaskCountByKr.set(t.keyResultId, (openTaskCountByKr.get(t.keyResultId) ?? 0) + 1);
        }
      }

      const allObjectives = snapshot.objectives.map((objSum) => {
        const rawObj = objById.get(objSum.id);
        const krsSorted = objSum.krs
          .slice()
          .sort((a, b) => (krById.get(a.id)?.order ?? 0) - (krById.get(b.id)?.order ?? 0));

        return {
          id: objSum.id,
          title: capText(objSum.title, CAP_TITLE),
          description: rawObj?.description ? capText(rawObj.description, CAP_TEXT) : null,
          reward: rawObj?.reward ? capText(rawObj.reward, 500) : null,
          order: rawObj?.order ?? 0,
          pct: objSum.pct,
          paceStatus: objSum.paceStatus,
          landing: objSum.landing,
          totalKeyResults: krsSorted.length,
          keyResults: krsSorted.slice(0, MAX_KRS_PER_OBJ).map((krSum) => {
            const rawKr = krById.get(krSum.id);
            const planUiValue = rawKr
              ? getEffectiveCurrentValue(
                  rawKr,
                  paceCtx.tasks,
                  paceCtx.focusDurationMinutes,
                  paceCtx.habits,
                  state.objectives,
                  state.cycles,
                )
              : krSum.value;
            return {
              id: krSum.id,
              title: capText(krSum.title, CAP_TITLE),
              completionMode: rawKr?.completionMode ?? 'manual',
              effectiveValue: krSum.value,
              planUiValue,
              storedCurrentValue: rawKr?.currentValue ?? 0,
              targetValue: krSum.target,
              unit: rawKr ? capText(rawKr.unit, CAP_UNIT) : '',
              pct: krSum.pct,
              paceStatus: krSum.paceStatus,
              confidence: rawKr?.confidence ?? 'not_set',
              habitId: rawKr?.habitId ?? null,
              linkedOpenTaskCount: openTaskCountByKr.get(krSum.id) ?? 0,
              linkedTotalTaskCount: totalTaskCountByKr.get(krSum.id) ?? 0,
              order: rawKr?.order ?? 0,
            };
          }),
        };
      });

      const objectives = allObjectives.slice(0, MAX_OBJECTIVES);

      return {
        exists,
        dataPath,
        ...(message ? { message } : {}),
        today: todayISO,
        cycle: {
          ...summarizeCycleHeader(targetCycle),
          markerPct: snapshot.markerPct,
          rollupPct: snapshot.rollupPct,
          closed: snapshot.closed,
        },
        totalObjectives: allObjectives.length,
        truncated: allObjectives.length > MAX_OBJECTIVES,
        objectives,
      };
    }),
  );
}
