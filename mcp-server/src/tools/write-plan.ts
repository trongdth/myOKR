import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpToolHost } from '../host';
import {
  DELETE_ANNOTATIONS,
  ToolInputError,
  WRITE_ANNOTATIONS,
  WRITE_CAPS,
  deleteConfirmSchema,
  idSchema,
  idempotencyKeySchema,
  isoDateSchema,
  withWriteBridge,
} from './common';

const taskBucketSchema = z.enum(['today', 'this_week', 'backlog']);
const categorySchema = z.enum(['do', 'decide', 'delegate', 'delete']);
const completionModeSchema = z.enum([
  'manual',
  'focus_hours',
  'focus_pomodoros',
  'completed_tasks',
  'habit',
]);
const confidenceSchema = z.enum(['on_track', 'at_risk', 'off_track', 'not_set']);

export function registerWritePlanTools(server: McpServer, host: McpToolHost): void {
  server.registerTool(
    'plan_create_task',
    {
      title: 'Create Plan Task',
      description: 'Creates a new task in Plan with optional bucket, Eisenhower category, dueDate, Pomodoro estimate, linked keyResultId, Notes, and sub-task todos.',
      inputSchema: {
        title: z.string().trim().min(1).max(WRITE_CAPS.TITLE_MAX),
        notes: z.string().max(WRITE_CAPS.NOTES_MAX).optional(),
        bucket: taskBucketSchema.optional(),
        category: categorySchema.optional(),
        dueDate: isoDateSchema.optional(),
        estimatedPomodoros: z.number().int().min(WRITE_CAPS.ESTIMATE_MIN).max(WRITE_CAPS.ESTIMATE_MAX).optional(),
        keyResultId: idSchema.optional(),
        todos: z
          .array(
            z.object({
              id: idSchema.optional(),
              text: z.string().trim().min(1).max(WRITE_CAPS.TODO_TEXT_MAX),
              completed: z.boolean().optional(),
            }),
          )
          .max(WRITE_CAPS.MAX_TODOS_PER_OP)
          .optional(),
        id: idSchema.optional(),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge(host, 'plan_create_task'),
  );

  server.registerTool(
    'plan_update_task',
    {
      title: 'Update Plan Task',
      description:
        'Updates a task in place using patch semantics, itemized todoOps/commentOps, optional expectedUpdatedAt concurrency check, and allowClearNotes safety guard.',
      inputSchema: {
        taskId: idSchema,
        expectedUpdatedAt: z.string().max(64).optional(),
        title: z.string().trim().min(1).max(WRITE_CAPS.TITLE_MAX).optional(),
        notes: z.string().max(WRITE_CAPS.NOTES_MAX).optional(),
        allowClearNotes: z.boolean().optional(),
        bucket: taskBucketSchema.optional(),
        category: categorySchema.nullable().optional(),
        dueDate: isoDateSchema.nullable().optional(),
        estimatedPomodoros: z.number().int().min(WRITE_CAPS.ESTIMATE_MIN).max(WRITE_CAPS.ESTIMATE_MAX).optional(),
        keyResultId: idSchema.nullable().optional(),
        isCompleted: z.boolean().optional(),
        todoOps: z
          .object({
            add: z
              .array(
                z.object({
                  id: idSchema.optional(),
                  text: z.string().trim().min(1).max(WRITE_CAPS.TODO_TEXT_MAX),
                  completed: z.boolean().optional(),
                }),
              )
              .max(WRITE_CAPS.MAX_TODOS_PER_OP)
              .optional(),
            toggleIds: z.array(idSchema).max(WRITE_CAPS.MAX_TODOS_PER_OP).optional(),
            update: z
              .array(
                z.object({
                  id: idSchema,
                  text: z.string().trim().min(1).max(WRITE_CAPS.TODO_TEXT_MAX).optional(),
                  completed: z.boolean().optional(),
                }),
              )
              .max(WRITE_CAPS.MAX_TODOS_PER_OP)
              .optional(),
            removeIds: z.array(idSchema).max(WRITE_CAPS.MAX_TODOS_PER_OP).optional(),
          })
          .optional(),
        commentOps: z
          .object({
            add: z
              .array(
                z.object({
                  id: idSchema.optional(),
                  text: z.string().trim().min(1).max(WRITE_CAPS.COMMENT_TEXT_MAX),
                }),
              )
              .max(WRITE_CAPS.MAX_COMMENTS_PER_OP)
              .optional(),
            update: z
              .array(
                z.object({
                  id: idSchema,
                  text: z.string().trim().min(1).max(WRITE_CAPS.COMMENT_TEXT_MAX),
                }),
              )
              .max(WRITE_CAPS.MAX_COMMENTS_PER_OP)
              .optional(),
            removeIds: z.array(idSchema).max(WRITE_CAPS.MAX_COMMENTS_PER_OP).optional(),
          })
          .optional(),
        confirm: z
          .boolean()
          .optional()
          .describe('Must be true when todoOps.removeIds or commentOps.removeIds is non-empty (requires AI delete permission).'),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge(host, 'plan_update_task', (args) => {
      const todoOpsTotal =
        (args.todoOps?.add?.length ?? 0) +
        (args.todoOps?.toggleIds?.length ?? 0) +
        (args.todoOps?.update?.length ?? 0) +
        (args.todoOps?.removeIds?.length ?? 0);
      if (todoOpsTotal > WRITE_CAPS.MAX_TODOS_PER_OP) {
        throw new ToolInputError(`todoOps exceeds max ${WRITE_CAPS.MAX_TODOS_PER_OP} total operations.`);
      }
      const commentOpsTotal =
        (args.commentOps?.add?.length ?? 0) +
        (args.commentOps?.update?.length ?? 0) +
        (args.commentOps?.removeIds?.length ?? 0);
      if (commentOpsTotal > WRITE_CAPS.MAX_COMMENTS_PER_OP) {
        throw new ToolInputError(`commentOps exceeds max ${WRITE_CAPS.MAX_COMMENTS_PER_OP} total operations.`);
      }
      const hasRemovals =
        (args.todoOps?.removeIds?.length ?? 0) > 0 || (args.commentOps?.removeIds?.length ?? 0) > 0;
      if (hasRemovals && args.confirm !== true) {
        throw new ToolInputError('Removing todos or comments requires confirm: true.');
      }
      const hasChange =
        args.title !== undefined ||
        args.notes !== undefined ||
        args.bucket !== undefined ||
        args.category !== undefined ||
        args.dueDate !== undefined ||
        args.estimatedPomodoros !== undefined ||
        args.keyResultId !== undefined ||
        args.isCompleted !== undefined ||
        todoOpsTotal > 0 ||
        commentOpsTotal > 0;
      if (!hasChange) {
        throw new ToolInputError('Provide at least one field or todoOps/commentOps mutation to update.');
      }
      const { idempotencyKey: _k, ...rest } = args;
      return rest;
    }),
  );

  server.registerTool(
    'plan_delete_task',
    {
      title: 'Delete Plan Task',
      description:
        'Deletes a task without Pomodoro focus history. Refuses tasks with completedPomodoros > 0 or DailyRecord session references. Requires AI delete permission and confirm: true.',
      inputSchema: {
        taskId: idSchema,
        confirm: deleteConfirmSchema,
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: DELETE_ANNOTATIONS,
    },
    withWriteBridge(host, 'plan_delete_task'),
  );

  server.registerTool(
    'plan_create_cycle',
    {
      title: 'Ensure OKR Cycle for Month',
      description: 'Ensures an OKR cycle exists for the specified 0-based month (0 = January .. 11 = December) and year, returning existing cycle if present.',
      inputSchema: {
        month: z.number().int().min(0).max(11).describe('0-based month index (0 = January, 11 = December)'),
        year: z.number().int().min(2020).max(2100),
        id: idSchema.optional(),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: {
        ...WRITE_ANNOTATIONS,
        idempotentHint: true,
      },
    },
    withWriteBridge(host, 'plan_create_cycle'),
  );

  server.registerTool(
    'plan_clone_cycle',
    {
      title: 'Clone Cycle Objectives & Key Results',
      description:
        'Clones Objectives and Key Results from a source cycle into an empty target month (0-based 0..11) and year. Refuses if the target month already has objectives.',
      inputSchema: {
        sourceCycleId: idSchema,
        targetMonth: z.number().int().min(0).max(11).describe('0-based month index (0 = January, 11 = December)'),
        targetYear: z.number().int().min(2020).max(2100),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge(host, 'plan_clone_cycle'),
  );

  server.registerTool(
    'plan_delete_cycle',
    {
      title: 'Delete Empty OKR Cycle',
      description:
        'Deletes an empty OKR cycle that is not today’s active resolveTodayCycle and has no weekly reviews. Requires AI delete permission and confirm: true.',
      inputSchema: {
        cycleId: idSchema,
        confirm: deleteConfirmSchema,
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: DELETE_ANNOTATIONS,
    },
    withWriteBridge(host, 'plan_delete_cycle'),
  );

  server.registerTool(
    'plan_create_objective',
    {
      title: 'Create Objective',
      description: 'Creates a new Objective inside an existing OKR cycle.',
      inputSchema: {
        cycleId: idSchema,
        title: z.string().trim().min(1).max(WRITE_CAPS.TITLE_MAX),
        description: z.string().max(WRITE_CAPS.DESCRIPTION_MAX).optional(),
        reward: z.string().max(WRITE_CAPS.REWARD_MAX).optional(),
        id: idSchema.optional(),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge(host, 'plan_create_objective'),
  );

  server.registerTool(
    'plan_update_objective',
    {
      title: 'Update Objective',
      description: 'Updates an Objective’s title, description, or reward (pass null to clear description/reward).',
      inputSchema: {
        objectiveId: idSchema,
        title: z.string().trim().min(1).max(WRITE_CAPS.TITLE_MAX).optional(),
        description: z.string().max(WRITE_CAPS.DESCRIPTION_MAX).nullable().optional(),
        reward: z.string().max(WRITE_CAPS.REWARD_MAX).nullable().optional(),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge(host, 'plan_update_objective', (args) => {
      if (args.title === undefined && args.description === undefined && args.reward === undefined) {
        throw new ToolInputError('Provide at least one of title, description, or reward.');
      }
      const { idempotencyKey: _k, ...rest } = args;
      return rest;
    }),
  );

  server.registerTool(
    'plan_delete_objective',
    {
      title: 'Delete Objective',
      description:
        'Deletes an Objective (and optionally its child Key Results when cascadeKeyResults is true), clearing task keyResultId links. Requires AI delete permission and confirm: true.',
      inputSchema: {
        objectiveId: idSchema,
        cascadeKeyResults: z.boolean().default(false),
        confirm: deleteConfirmSchema,
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: DELETE_ANNOTATIONS,
    },
    withWriteBridge(host, 'plan_delete_objective'),
  );

  server.registerTool(
    'plan_create_key_result',
    {
      title: 'Create Key Result',
      description: 'Creates a new Key Result under an Objective with configurable completionMode, targetValue, unit, optional habitId, and Confidence.',
      inputSchema: {
        objectiveId: idSchema,
        title: z.string().trim().min(1).max(WRITE_CAPS.TITLE_MAX),
        targetValue: z.number().positive().max(WRITE_CAPS.MAX_KR_TARGET),
        completionMode: completionModeSchema.default('manual'),
        currentValue: z.number().min(0).max(WRITE_CAPS.MAX_KR_TARGET).optional(),
        unit: z.string().max(WRITE_CAPS.UNIT_MAX).optional(),
        habitId: idSchema.optional(),
        confidence: confidenceSchema.optional(),
        id: idSchema.optional(),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge(host, 'plan_create_key_result', (args) => {
      if (args.habitId !== undefined && args.completionMode !== 'habit') {
        throw new ToolInputError('habitId can only be set when completionMode is "habit".');
      }
      if (args.completionMode !== 'manual' && args.currentValue !== undefined && args.currentValue !== 0) {
        throw new ToolInputError(`Cannot set manual currentValue for derived mode "${args.completionMode}".`);
      }
      const { idempotencyKey: _k, ...rest } = args;
      return rest;
    }),
  );

  server.registerTool(
    'plan_update_key_result',
    {
      title: 'Update Key Result',
      description:
        'Updates a Key Result’s title, targetValue, manual currentValue, completionMode (syncing unit), habitId link, or Confidence. Blocks manual currentValue edits on derived KRs.',
      inputSchema: {
        keyResultId: idSchema,
        title: z.string().trim().min(1).max(WRITE_CAPS.TITLE_MAX).optional(),
        targetValue: z.number().positive().max(WRITE_CAPS.MAX_KR_TARGET).optional(),
        currentValue: z.number().min(0).max(WRITE_CAPS.MAX_KR_TARGET).optional(),
        completionMode: completionModeSchema.optional(),
        unit: z.string().max(WRITE_CAPS.UNIT_MAX).optional(),
        habitId: idSchema.nullable().optional(),
        confidence: confidenceSchema.optional(),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge(host, 'plan_update_key_result', (args) => {
      const hasChange =
        args.title !== undefined ||
        args.targetValue !== undefined ||
        args.currentValue !== undefined ||
        args.completionMode !== undefined ||
        args.unit !== undefined ||
        args.habitId !== undefined ||
        args.confidence !== undefined;
      if (!hasChange) {
        throw new ToolInputError('Provide at least one field to update.');
      }
      const { idempotencyKey: _k, ...rest } = args;
      return rest;
    }),
  );

  server.registerTool(
    'plan_delete_key_result',
    {
      title: 'Delete Key Result',
      description:
        'Deletes a Key Result and clears task keyResultId references to it. Requires AI delete permission and confirm: true.',
      inputSchema: {
        keyResultId: idSchema,
        confirm: deleteConfirmSchema,
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: DELETE_ANNOTATIONS,
    },
    withWriteBridge(host, 'plan_delete_key_result'),
  );
}
