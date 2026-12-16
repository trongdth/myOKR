import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { mondayIsoDateSchema, promptIdSchema } from './tools/common';

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'weekly-review-coach',
    {
      title: 'Weekly Review Coach',
      description:
        'Guides the user through Week at a glance, Score key results, and Reflect (One change) using myOKR review context and cycle pace, with optional draft saving when the write bridge is active.',
      argsSchema: {
        weekStart: mondayIsoDateSchema.optional().describe('Optional Monday YYYY-MM-DD (defaults to last finished week)'),
      },
    },
    (args) => {
      const weekPart = args.weekStart ? ` for weekStart="${args.weekStart}"` : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Please coach me through my weekly review in myOKR${weekPart}.`,
                `1. Call \`analytics_get_week_review_context\`${args.weekStart ? ` with weekStart="${args.weekStart}"` : ''}, then pass its returned \`cycle.id\` to \`analytics_get_cycle_pace\` (\`cycleId\`) so pace matches the exact cycle being reviewed.`,
                `2. Summarize Week at a glance (focus sessions, tasks done vs carried, habits %, KR moves, and any unlinked sessions that would change derived KR numbers).`,
                `3. Walk me through **Score key results** (using canonical Confidence labels: On track, At risk, Off track; clearly distinguishing them from derived Pace status).`,
                `4. Help me draft concise answers for **Reflect**, ending with one concrete **One change** commitment for next week.`,
                `Note: After I confirm my choices, if myOKR desktop is open with the write bridge enabled you may use \`analytics_link_unlinked_tasks\` and \`analytics_save_review_draft\` (never overwriting completed reviews — I will click Finish inside myOKR).`,
              ].join('\n'),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    'plan-my-day',
    {
      title: 'Plan My Day',
      description:
        'Builds a realistic task order within today\'s Pomodoro budget using focus_get_day_plan, cycle pace, and habit status.',
      argsSchema: {
        focusNote: z.string().max(300).optional().describe('Optional constraint or energy note for today'),
      },
    },
    (args) => {
      const noteLine = args.focusNote?.trim()
        ? `\nUser constraint for today: ${JSON.stringify(args.focusNote.trim())}`
        : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Help me plan my focus tasks for today in myOKR.${noteLine}`,
                `1. Call \`focus_get_day_plan\`, \`analytics_get_cycle_pace\`, and \`focus_list_habits\`.`,
                `2. Check remaining Pomodoro budget today, any active One change commitment, and whether any tracked KR is Behind pace or At risk.`,
                `3. Propose a realistic NOW task + ordered Up Next sequence fitting inside the remaining Pomodoro budget, calling out any high-urgency overflow tasks or habits due today.`,
                `Note: When myOKR desktop is open with the write bridge enabled, \`focus_get_day_plan\` includes live TodayPlan ordering and active timer state (\`source: "live_bridge"\`), and once I confirm a plan you may apply it via \`focus_update_day_plan\`. When myOKR is closed, \`focus_get_day_plan\` returns \`disk_ranked\`.`,
              ].join('\n'),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    'diagnose-behind-pace',
    {
      title: 'Diagnose Behind-Pace Objectives',
      description:
        'Explains why the worst objective/KR is lagging against the cycle Pace marker and suggests concrete next tasks.',
      argsSchema: {
        cycleId: promptIdSchema.optional().describe('Optional OKR cycle ID (defaults to current Plan/Progress cycle)'),
      },
    },
    (args) => {
      const cycleArg = args.cycleId ? ` with cycleId=${JSON.stringify(args.cycleId)}` : '';
      const taskArgs = args.cycleId
        ? `status="active", cycleId=${JSON.stringify(args.cycleId)}, cycleScope="exact_cycle"`
        : `status="active", cycleScope="active_and_rolled_over"`;
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Diagnose why my OKRs are falling behind pace in myOKR.`,
                `1. Call \`analytics_get_cycle_pace\`${cycleArg}, \`plan_list_objectives\`${cycleArg}, and \`plan_list_tasks\` (${taskArgs}; also check \`cycleScope="all"\` if unlinked/rolled-over backlog tasks might help).`,
                `2. Explain the gap between current progress and the Pace marker, using WhyRows (needed/week, actual avg, to finish) and Trajectory gaps.`,
                `3. Flag any unlinked sessions or unserved KRs (0 linked tasks via \`linkedOpenTaskCount\` / \`linkedTotalTaskCount\`, or \`completionMode="habit"\` missing \`habitId\`), suggest the top 2–3 concrete next tasks to recover pace, and offer to create them via \`plan_create_task\` once confirmed.`,
              ].join('\n'),
            },
          },
        ],
      };
    },
  );
}
