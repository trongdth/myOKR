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
  mondayIsoDateSchema,
  withWriteBridge,
} from './common';

const confidenceSchema = z.enum(['on_track', 'at_risk', 'off_track', 'not_set']);
const promptTypeSchema = z.enum(['at_risk', 'mover', 'one_change', 'free']);

export function registerWriteAnalyticsTools(server: McpServer, host: McpToolHost): void {
  server.registerTool(
    'analytics_save_review_draft',
    {
      title: 'Save Weekly Review Draft',
      description:
        'Saves or merges entries and reflection prompts into a draft Weekly review for a finished week (never marks a review completed, never overwrites completed reviews, and recomputes derived KR metrics and pomodoroStats).',
      inputSchema: {
        weekStart: mondayIsoDateSchema,
        cycleId: idSchema.optional(),
        entries: z
          .array(
            z.object({
              keyResultId: idSchema,
              currentValue: z.number().min(0).max(WRITE_CAPS.MAX_KR_TARGET).optional(),
              confidence: confidenceSchema.optional(),
              note: z.string().max(WRITE_CAPS.NOTES_MAX).nullable().optional(),
            }),
          )
          .max(WRITE_CAPS.MAX_REVIEW_ENTRIES)
          .optional(),
        prompts: z
          .array(
            z.object({
              id: idSchema.optional(),
              type: promptTypeSchema,
              keyResultId: idSchema.optional(),
              text: z.string().trim().min(1).max(WRITE_CAPS.TITLE_MAX).optional(),
              answer: z.string().max(WRITE_CAPS.PROMPT_ANSWER_MAX),
            }),
          )
          .max(WRITE_CAPS.MAX_REVIEW_PROMPTS)
          .optional(),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge(host, 'analytics_save_review_draft', (args) => {
      if (args.prompts) {
        for (const p of args.prompts) {
          if (p.type === 'one_change' && p.answer.length > WRITE_CAPS.ONE_CHANGE_MAX) {
            throw new ToolInputError(
              `one_change prompt answer exceeds max length of ${WRITE_CAPS.ONE_CHANGE_MAX} characters.`,
            );
          }
        }
      }
      const { idempotencyKey: _k, ...rest } = args;
      return rest;
    }),
  );

  server.registerTool(
    'analytics_delete_review_draft',
    {
      title: 'Delete Weekly Review Draft',
      description:
        'Deletes an unfinished draft Weekly review by weekStart Monday. Completed reviews cannot be deleted. Requires AI delete permission and confirm: true.',
      inputSchema: {
        weekStart: mondayIsoDateSchema,
        confirm: deleteConfirmSchema,
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: DELETE_ANNOTATIONS,
    },
    withWriteBridge(host, 'analytics_delete_review_draft'),
  );

  server.registerTool(
    'analytics_link_unlinked_tasks',
    {
      title: 'Link Unlinked Tasks to Key Results',
      description:
        'Assigns keyResultId for tasks that do not yet have a valid Key Result link inside the target OKR cycle (never reassigns tasks already linked in that cycle).',
      inputSchema: {
        cycleId: idSchema,
        assignments: z.record(idSchema, idSchema),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    withWriteBridge(host, 'analytics_link_unlinked_tasks', (args) => {
      const entries = Object.entries(args.assignments);
      if (entries.length === 0) {
        throw new ToolInputError('assignments must map at least one taskId to a keyResultId.');
      }
      if (entries.length > WRITE_CAPS.MAX_LINK_ASSIGNMENTS) {
        throw new ToolInputError(
          `assignments exceeds max ${WRITE_CAPS.MAX_LINK_ASSIGNMENTS} task links per call.`,
        );
      }
      const { idempotencyKey: _k, ...rest } = args;
      return rest;
    }),
  );
}
