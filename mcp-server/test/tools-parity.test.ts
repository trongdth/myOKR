import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as Automerge from '@automerge/automerge';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { computeBestFocusWindow, computeFocusWindowBuckets } from '../../src/lib/best-focus-window';
import { parseDateKey } from '../../src/lib/date-utils';
import type { AppState } from '../../src/lib/domain-types';
import { resolveCurrentCycle, resolveTodayCycle } from '../../src/lib/month-cycle';
import { emptyAppState } from '../../src/lib/normalizers';
import {
  buildHabitWeekMatrix,
  computeFocusBreakdown,
  computeFocusStreak,
  computeHabitStreaks,
} from '../../src/lib/okr-pure';
import { computeCyclePaceSnapshot, computeWhyRows } from '../../src/lib/pace';
import { computeWeekGlance } from '../../src/lib/review-insights';
import { buildTodayList, getCompletedPomodorosToday } from '../../src/lib/today-focus-pure';
import {
  getAccessPermissionState,
  getToolRuntimeState,
  getToolStateLabel,
  getToolStateReason,
  matchesCatalogQuery,
  MCP_PROMPT_CATALOG,
  MCP_TOOL_CATALOG,
  MCP_TOOL_DOMAINS,
  MCP_TOOLS_BY_DOMAIN,
  summarizeMcpCatalog,
} from '../../src/lib/mcp-tool-catalog';
import { clearLoaderCache } from '../src/loader';
import { createNodeMcpHost } from '../src/node-host';
import { createMyOkrMcpServer } from '../src/server';

function makeParityFixture(): AppState {
  const base = emptyAppState();
  const longNotes = `${'Plan details & checklist. '.repeat(90)}END_MARKER`;

  base.settings = {
    ...base.settings,
    focusDuration: 25,
    shortBreakDuration: 5,
    longBreakDuration: 15,
    pomosBeforeLongBreak: 4,
  };

  base.cycles = [
    {
      id: 'cycle-oct',
      name: 'October 2026',
      month: 9,
      year: 2026,
      isActive: false,
      createdAt: '2026-10-01T00:00:00.000Z',
    },
    {
      id: 'cycle-dec-empty',
      name: 'December 2026 Twin Empty',
      month: 11,
      year: 2026,
      isActive: false,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'cycle-dec-main',
      name: 'December 2026',
      month: 11,
      year: 2026,
      isActive: true,
      createdAt: '2026-12-02T00:00:00.000Z',
    },
    {
      id: 'cycle-jan',
      name: 'January 2027',
      month: 0,
      year: 2027,
      isActive: false,
      createdAt: '2026-12-27T00:00:00.000Z',
    },
  ];

  base.objectives = [
    {
      id: 'obj-oct',
      cycleId: 'cycle-oct',
      title: 'October Goal',
      order: 0,
      createdAt: '2026-10-01T09:00:00.000Z',
    },
    {
      id: 'obj-dec-1',
      cycleId: 'cycle-dec-main',
      title: 'Ship MCP Integration',
      description: 'Deliver read-only MCP access with full UI parity.',
      reward: 'Quiet weekend',
      order: 0,
      createdAt: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'obj-dec-2',
      cycleId: 'cycle-dec-main',
      title: 'Dormant Documentation Goal',
      order: 1,
      createdAt: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'obj-jan-1',
      cycleId: 'cycle-jan',
      title: 'January Kickoff',
      order: 0,
      createdAt: '2026-12-28T08:00:00.000Z',
    },
  ];

  base.habits = [
    {
      id: 'habit-1',
      name: 'Deep reading',
      status: 'in_progress',
      ticks: ['2026-12-01', '2026-12-08', '2026-12-10', '2026-12-14', '2026-12-15', '2026-12-21'],
      createdAt: '2026-11-15T08:00:00.000Z',
      updatedAt: '2026-12-21T08:00:00.000Z',
    },
    {
      id: 'habit-2',
      name: 'Evening Shutdown',
      status: 'formed',
      ticks: ['2026-12-14', '2026-12-16', '2026-12-21'],
      createdAt: '2026-11-01T08:00:00.000Z',
      updatedAt: '2026-12-21T08:00:00.000Z',
    },
  ];

  base.keyResults = [
    {
      id: 'kr-oct',
      objectiveId: 'obj-oct',
      title: 'Legacy milestone',
      targetValue: 5,
      currentValue: 3,
      unit: 'tasks',
      confidence: 'on_track',
      completionMode: 'manual',
      order: 0,
      createdAt: '2026-10-01T09:00:00.000Z',
      updatedAt: '2026-10-15T09:00:00.000Z',
    },
    {
      id: 'kr-manual',
      objectiveId: 'obj-dec-1',
      title: 'Complete RFC review',
      targetValue: 100,
      currentValue: 65,
      unit: '%',
      confidence: 'on_track',
      completionMode: 'manual',
      order: 0,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    },
    {
      id: 'kr-hours',
      objectiveId: 'obj-dec-1',
      title: 'Deep implementation hours',
      targetValue: 10,
      currentValue: 0,
      unit: 'hours',
      confidence: 'at_risk',
      completionMode: 'focus_hours',
      order: 1,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    },
    {
      id: 'kr-pomos',
      objectiveId: 'obj-dec-1',
      title: 'Verification pomodoros',
      targetValue: 8,
      currentValue: 0,
      unit: 'pomodoros',
      confidence: 'off_track',
      completionMode: 'focus_pomodoros',
      order: 2,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    },
    {
      id: 'kr-tasks',
      objectiveId: 'obj-dec-1',
      title: 'Ship subtasks',
      targetValue: 4,
      currentValue: 0,
      unit: 'tasks',
      confidence: 'not_set',
      completionMode: 'completed_tasks',
      order: 3,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    },
    {
      id: 'kr-habit',
      objectiveId: 'obj-dec-1',
      title: 'Reading streak',
      targetValue: 10,
      currentValue: 0,
      unit: 'ticks',
      confidence: 'on_track',
      completionMode: 'habit',
      habitId: 'habit-1',
      order: 4,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    },
    {
      id: 'kr-dormant',
      objectiveId: 'obj-dec-2',
      title: 'Publish changelog',
      targetValue: 100,
      currentValue: 10,
      unit: '%',
      confidence: 'off_track',
      completionMode: 'manual',
      order: 0,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'kr-jan',
      objectiveId: 'obj-jan-1',
      title: 'Plan Q1 backlog',
      targetValue: 10,
      currentValue: 0,
      unit: 'tasks',
      confidence: 'on_track',
      completionMode: 'completed_tasks',
      order: 0,
      createdAt: '2026-12-28T08:00:00.000Z',
      updatedAt: '2026-12-28T08:00:00.000Z',
    },
  ];

  base.tasks = [
    {
      id: 'task-hours-1',
      title: 'Implement [v2].*(alpha)+ loader',
      description: longNotes,
      todos: [
        { id: 'td-1', text: 'Verify [regex] chars', completed: true, createdAt: '2026-12-10T08:00:00.000Z' },
        { id: 'td-2', text: 'Write tests', completed: false, createdAt: '2026-12-10T09:00:00.000Z' },
      ],
      comments: [
        { id: 'cm-1', text: 'Checked edge cases', createdAt: '2026-12-12T10:00:00.000Z' },
      ],
      estimatedPomodoros: 4,
      completedPomodoros: 2,
      isCompleted: false,
      createdAt: '2026-12-02T08:00:00.000Z',
      category: 'do',
      bucket: 'today',
      dueDate: '2026-12-22',
      keyResultId: 'kr-hours',
    },
    {
      id: 'task-pomos-1',
      title: 'Audit pace calculations',
      estimatedPomodoros: 3,
      completedPomodoros: 1,
      isCompleted: false,
      createdAt: '2026-12-03T08:00:00.000Z',
      category: 'decide',
      bucket: 'this_week',
      dueDate: '2026-12-25',
      keyResultId: 'kr-pomos',
    },
    {
      id: 'task-delete-cat',
      title: 'Low-priority cleanup task',
      description: 'Marked as delete category — Plan shows it, Focus drops it.',
      estimatedPomodoros: 1,
      completedPomodoros: 0,
      isCompleted: false,
      createdAt: '2026-12-04T08:00:00.000Z',
      category: 'delete',
      bucket: 'backlog',
    },
    {
      id: 'task-rollover',
      title: 'Rolled-over October task',
      estimatedPomodoros: 2,
      completedPomodoros: 0,
      isCompleted: false,
      createdAt: '2026-10-10T08:00:00.000Z',
      category: 'delegate',
      bucket: 'backlog',
      keyResultId: 'kr-oct',
    },
    {
      id: 'task-done-1',
      title: 'Done linked subtask',
      estimatedPomodoros: 2,
      completedPomodoros: 2,
      isCompleted: true,
      createdAt: '2026-12-10T08:00:00.000Z',
      completedAt: '2026-12-16T15:00:00.000Z',
      category: 'do',
      bucket: 'today',
      keyResultId: 'kr-tasks',
    },
  ];

  // Construct history with morning completed focus sessions + breaks + unlinked sessions
  base.history = [
    {
      date: '2026-12-08',
      completedPomodoros: 2,
      totalFocusMinutes: 50,
      tasksCompleted: 0,
      sessions: [
        { startedAt: '2026-12-08T10:00:00', endedAt: '2026-12-08T10:25:00', type: 'focus', taskId: 'task-hours-1', completed: true },
        { startedAt: '2026-12-08T10:30:00', endedAt: '2026-12-08T10:55:00', type: 'focus', taskId: 'task-pomos-1', completed: true },
        // Completed break session in 06:00-08:00 window MUST be excluded from Best Time to Focus!
        { startedAt: '2026-12-08T06:00:00', endedAt: '2026-12-08T06:05:00', type: 'shortBreak', completed: true },
      ],
    },
    {
      date: '2026-12-15',
      completedPomodoros: 2,
      totalFocusMinutes: 50,
      tasksCompleted: 0,
      sessions: [
        { startedAt: '2026-12-15T10:00:00', endedAt: '2026-12-15T10:25:00', type: 'focus', taskId: 'task-hours-1', completed: true },
        { startedAt: '2026-12-15T11:00:00', endedAt: '2026-12-15T11:25:00', type: 'focus', completed: true }, // unlinked!
        { startedAt: '2026-12-15T06:15:00', endedAt: '2026-12-15T06:20:00', type: 'longBreak', completed: true },
      ],
    },
    {
      date: '2026-12-21',
      completedPomodoros: 1,
      totalFocusMinutes: 25,
      tasksCompleted: 0,
      sessions: [
        { startedAt: '2026-12-21T10:00:00', endedAt: '2026-12-21T10:25:00', type: 'focus', taskId: 'task-pomos-1', completed: true },
        { startedAt: '2026-12-21T06:30:00', endedAt: '2026-12-21T06:35:00', type: 'shortBreak', completed: true },
      ],
    },
    {
      date: '2026-12-22',
      completedPomodoros: 1,
      totalFocusMinutes: 25,
      tasksCompleted: 0,
      sessions: [
        { startedAt: '2026-12-22T10:15:00', endedAt: '2026-12-22T10:40:00', type: 'focus', taskId: 'task-hours-1', completed: true },
      ],
    },
  ];

  // Reviews:
  // 1) Finished review for week 2026-12-07..2026-12-13 (with stale derived entry to verify annotation)
  // 2) Draft review for week 2026-12-14..2026-12-20 with stale entry to verify live-refresh!
  base.reviews = [
    {
      id: 'rev-dec-w2',
      weekStartDate: '2026-12-07',
      weekEndDate: '2026-12-13',
      cycleId: 'cycle-dec-main',
      completedAt: '2026-12-14T08:00:00.000Z',
      entries: [
        { keyResultId: 'kr-hours', previousValue: 99, currentValue: 99, confidence: 'at_risk' },
        { keyResultId: 'kr-dormant', previousValue: 10, currentValue: 10, confidence: 'off_track' },
      ],
      prompts: [
        {
          id: 'p-one-change',
          type: 'one_change',
          text: 'One change for next week',
          answer: 'Block 10am–11am daily for coding.',
        },
      ],
      pomodoroStats: {
        totalPomodoros: 2,
        totalFocusMinutes: 50,
        tasksCompleted: 0,
        pomodorosByKeyResult: { 'kr-hours': 1, 'kr-pomos': 1 },
      },
    },
    {
      id: 'rev-dec-w3-draft',
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      cycleId: 'cycle-dec-main',
      // No completedAt => draft!
      entries: [
        { keyResultId: 'kr-hours', previousValue: 999, currentValue: 999, confidence: 'at_risk' },
        { keyResultId: 'kr-tasks', previousValue: 999, currentValue: 999, confidence: 'not_set' },
      ],
      prompts: [],
      pomodoroStats: {
        totalPomodoros: 2,
        totalFocusMinutes: 50,
        tasksCompleted: 1,
        pomodorosByKeyResult: { 'kr-hours': 1 },
      },
    },
  ];

  return base;
}

function writeAutomergeFixture(state: AppState): Uint8Array {
  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, (d) => {
    Object.assign(d, state);
  });
  const bytes = Automerge.save(doc);
  Automerge.free(doc);
  return bytes;
}

async function callJsonTool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  assert.notEqual(res.isError, true, `Unexpected tool error for ${name}: ${JSON.stringify(res.content)}`);
  assert.equal(res.structuredContent, undefined, `${name} must omit structuredContent`);
  const content = res.content as Array<{ type: string; text: string }>;
  const first = content[0];
  assert.equal(first?.type, 'text');
  return JSON.parse(first.text) as Record<string, any>;
}

async function setupClient(state: AppState) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-parity-'));
  const dataPath = path.join(dir, 'myokr-data.automerge');
  await fs.writeFile(dataPath, writeAutomergeFixture(state));

  const prevPath = process.env.MYOKR_DATA_PATH;
  process.env.MYOKR_DATA_PATH = dataPath;
  clearLoaderCache();

  const server = createMyOkrMcpServer(createNodeMcpHost());
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    dataPath,
    client,
    async cleanup() {
      await Promise.allSettled([client.close(), server.close()]);
      clearLoaderCache();
      if (prevPath === undefined) delete process.env.MYOKR_DATA_PATH;
      else process.env.MYOKR_DATA_PATH = prevPath;
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

test('Focus, Plan, and Analytics tools match UI pure helpers and handle month boundaries, twin cycles, and edge cases', async () => {
  const state = makeParityFixture();
  const ctx = await setupClient(state);

  try {
    const todayISO = '2026-12-22';
    const todayDate = parseDateKey(todayISO);

    // 1. focus_get_day_plan parity + exclusion of category='delete' + twin-cycle resolution
    const dayPlan = await callJsonTool(ctx.client, 'focus_get_day_plan', { today: todayISO });
    assert.equal(dayPlan.source, 'disk_ranked');
    assert.equal(dayPlan.todayCycle.id, 'cycle-dec-main');
    assert.equal(dayPlan.excludedDeleteCount, 1);
    assert.equal(dayPlan.totalOpenTasks, 4);
    // Week 2026-12-14 is only a draft, so per RFC 0003 it yields no active One change on 2026-12-22
    assert.equal(dayPlan.oneChangeCommitment, null);
    assert.equal(dayPlan.lastWeekReviewStatus.weekStart, '2026-12-14');
    assert.equal(dayPlan.lastWeekReviewStatus.state, 'draft');

    // During week 2026-12-14 (on 2026-12-15), completed review 2026-12-07 supplies One change commitment
    const dec15Plan = await callJsonTool(ctx.client, 'focus_get_day_plan', { today: '2026-12-15' });
    assert.equal(dec15Plan.oneChangeCommitment, 'Block 10am–11am daily for coding.');
    assert.equal(dec15Plan.lastWeekReviewStatus.weekStart, '2026-12-07');
    assert.equal(dec15Plan.lastWeekReviewStatus.state, 'reviewed');

    const decSnap = computeCyclePaceSnapshot(
      state.cycles.find((c) => c.id === 'cycle-dec-main')!,
      state.objectives,
      state.keyResults,
      {
        tasks: state.tasks,
        history: state.history,
        habits: state.habits,
        reviews: state.reviews,
        focusDurationMinutes: state.settings.focusDuration,
      },
      todayISO,
    );
    const directToday = buildTodayList(state.tasks, state.keyResults, state.settings, null, {
      completedToday: 1,
      krPaceMap: decSnap.krPaceMap,
      now: todayDate,
    });
    assert.equal(dayPlan.nowTask.id, directToday.picked[0].id);
    assert.deepEqual(
      dayPlan.upNext.map((t: { id: string }) => t.id),
      directToday.picked.slice(1).map((t) => t.id),
    );
    assert.equal(dayPlan.overflowCount, directToday.overflowCount);

    // 2. Dec 29 exclusive week boundary: Focus resolves cycle-jan while Plan/Progress resolve cycle-dec-main (closed)
    const dec29Focus = await callJsonTool(ctx.client, 'focus_get_day_plan', { today: '2026-12-29' });
    assert.equal(dec29Focus.todayCycle.id, 'cycle-jan');
    assert.equal(
      dec29Focus.todayCycle.id,
      resolveTodayCycle(state.cycles, state.objectives, '2026-12-29')!.id,
    );

    const dec29Cycles = await callJsonTool(ctx.client, 'plan_list_cycles', { today: '2026-12-29' });
    assert.equal(dec29Cycles.currentPlanCycleId, 'cycle-dec-main');
    assert.equal(dec29Cycles.todayFocusCycleId, 'cycle-jan');
    const janRow = dec29Cycles.cycles.find((c: { id: string }) => c.id === 'cycle-jan');
    const decMainRow = dec29Cycles.cycles.find((c: { id: string }) => c.id === 'cycle-dec-main');
    assert.equal(janRow.isTodayFocusCycle, true);
    assert.equal(decMainRow.isCurrentPlanCycle, true);
    assert.equal(decMainRow.isClosed, true);

    const dec29Pace = await callJsonTool(ctx.client, 'analytics_get_cycle_pace', { today: '2026-12-29' });
    assert.equal(dec29Pace.cycle.id, 'cycle-dec-main');
    assert.equal(dec29Pace.cycle.closed, true);
    assert.equal(dec29Pace.cycle.markerPct, 100);
    assert.equal(dec29Pace.selectedTarget.whyRows, null);

    // 3. focus_list_habits parity + status filter + future-tick consistency + historical cycle filter
    const habitsRes = await callJsonTool(ctx.client, 'focus_list_habits', {
      status: 'all',
      weekStart: '2026-12-14',
      windowDays: 30,
      today: todayISO,
    });
    const directMatrix = buildHabitWeekMatrix(state.habits, '2026-12-14', todayISO);
    assert.equal(habitsRes.habits.length, 2);
    assert.equal(habitsRes.weekMatrixSummary.scope, 'all_habits');
    assert.equal(habitsRes.weekMatrixSummary.completed, directMatrix.completed);
    assert.equal(habitsRes.habits[0].linkedActiveCycleKrs[0].id, 'kr-habit');
    assert.equal(habitsRes.habits[0].linkedHistoricalKrCount, 0);

    // Filtering status='in_progress' still marks weekMatrixSummary with scope='all_habits'
    const inProgHabits = await callJsonTool(ctx.client, 'focus_list_habits', {
      status: 'in_progress',
      weekStart: '2026-12-14',
      today: '2026-12-15',
    });
    assert.equal(inProgHabits.habits.length, 1);
    assert.equal(inProgHabits.weekMatrixSummary.scope, 'all_habits');
    // Both shared pure helpers AND MCP clamp ticks dated > today consistently
    const clampedDirectMatrix = buildHabitWeekMatrix(state.habits, '2026-12-14', '2026-12-15');
    assert.equal(clampedDirectMatrix.rows[1].cells.find((c) => c.date === '2026-12-16')?.state, 'future');
    assert.equal(clampedDirectMatrix.rows[0].ticksInWeek, 2);
    assert.equal(clampedDirectMatrix.rows[1].ticksInWeek, 1);
    assert.equal(clampedDirectMatrix.completed, 3);
    assert.deepEqual(computeHabitStreaks(state.habits[0].ticks, '2026-12-15'), {
      current: inProgHabits.habits[0].currentStreak,
      best: inProgHabits.habits[0].bestStreak,
    });
    const allHabitsOn15 = await callJsonTool(ctx.client, 'focus_list_habits', {
      status: 'all',
      weekStart: '2026-12-14',
      today: '2026-12-15',
    });
    const habit2Cells = allHabitsOn15.habits[1].weekCells as Array<{ date: string; state: string }>;
    assert.equal(habit2Cells.find((c) => c.date === '2026-12-16')?.state, 'future');
    assert.equal(allHabitsOn15.habits[1].ticksInWeek, 1);
    assert.equal(inProgHabits.habits[0].ticksInWeek, 2);
    assert.equal(inProgHabits.weekMatrixSummary.completed, 3); // habit-1 (Dec 14, 15) + habit-2 (Dec 14)

    // 4. plan_list_tasks preserves category='delete', handles regex chars & cycleScope
    // Default (no cycleId, no cycleScope) uses 'all' matching Plan UI openTasks
    const activeTasks = await callJsonTool(ctx.client, 'plan_list_tasks', { today: todayISO });
    assert.equal(activeTasks.cycleScope, 'all');
    assert.equal(activeTasks.total, 4);
    assert.ok(activeTasks.items.some((t: { id: string; category: string }) => t.id === 'task-delete-cat' && t.category === 'delete'));
    assert.ok(activeTasks.items.some((t: { id: string }) => t.id === 'task-rollover'));

    const exactDecTasks = await callJsonTool(ctx.client, 'plan_list_tasks', {
      cycleId: 'cycle-dec-main',
      cycleScope: 'exact_cycle',
      today: todayISO,
    });
    assert.equal(exactDecTasks.total, 2);

    const searchRegex = await callJsonTool(ctx.client, 'plan_list_tasks', {
      search: '[v2].*(ALPHA)+',
      today: todayISO,
    });
    assert.equal(searchRegex.total, 1);
    assert.equal(searchRegex.items[0].id, 'task-hours-1');
    assert.equal(searchRegex.items[0].hasNotes, true);
    assert.equal(searchRegex.items[0].notesPreview.length, 180);

    // 5. plan_get_task notesMaxChars truncation + todos/comments
    const taskDetail = await callJsonTool(ctx.client, 'plan_get_task', {
      taskId: 'task-hours-1',
      notesMaxChars: 500,
    });
    assert.equal(taskDetail.notesTruncated, true);
    assert.equal(taskDetail.notes.length, 500);
    assert.equal(taskDetail.todosTotal, 2);
    assert.equal(taskDetail.commentsTotal, 1);
    assert.equal(taskDetail.cycle.id, 'cycle-dec-main');

    // 6. plan_list_objectives derives all 5 completion modes identically to pace snapshot
    const objectivesRes = await callJsonTool(ctx.client, 'plan_list_objectives', { today: todayISO });
    assert.equal(objectivesRes.cycle.id, 'cycle-dec-main');
    assert.equal(objectivesRes.cycle.rollupPct, decSnap.rollupPct);
    const krsById = new Map<string, Record<string, any>>();
    for (const o of objectivesRes.objectives) {
      for (const k of o.keyResults) krsById.set(k.id, k);
    }
    assert.equal(krsById.get('kr-manual')?.effectiveValue, 65);
    assert.equal(krsById.get('kr-hours')?.effectiveValue, Math.round((3 * 25 / 60) * 100) / 100);
    assert.equal(krsById.get('kr-pomos')?.effectiveValue, 2);
    assert.equal(krsById.get('kr-tasks')?.effectiveValue, 1);
    assert.equal(krsById.get('kr-habit')?.effectiveValue, 6);

    // 7. analytics_get_focus_summary excludes break sessions from Best Time to Focus & matches computeFocusBreakdown
    const focusSummary = await callJsonTool(ctx.client, 'analytics_get_focus_summary', {
      lookbackDays: 30,
      today: todayISO,
    });
    const focusOnlyHist = state.history.map((d) => ({
      ...d,
      sessions: d.sessions.filter((s) => s.type === 'focus'),
    }));
    const expectedBest = computeBestFocusWindow(focusOnlyHist, todayDate, 30);
    const expectedBuckets = computeFocusWindowBuckets(focusOnlyHist, expectedBest.bestWindow, todayDate, 30);
    const expectedBreakdown = computeFocusBreakdown({
      cycleId: 'cycle-dec-main',
      objectives: state.objectives,
      keyResults: state.keyResults,
      tasks: state.tasks,
      history: state.history,
      startDate: decSnap.span?.start,
      endDate: decSnap.span?.end,
      todayISO,
    });
    assert.deepEqual(focusSummary.streak, computeFocusStreak(state.history, todayDate));
    assert.deepEqual(focusSummary.lookback.bestFocusWindow, expectedBest);
    assert.deepEqual(focusSummary.lookback.focusWindowBuckets, expectedBuckets);
    // Bucket 06:00-08:00 had only shortBreak/longBreak sessions, so focus-only started count MUST be 0!
    assert.equal(focusSummary.lookback.focusWindowBuckets.find((b: { startH: number }) => b.startH === 6).started, 0);
    assert.deepEqual(focusSummary.cycleBreakdown.objectiveBreakdown, expectedBreakdown.objectiveBreakdown);
    assert.equal(focusSummary.cycleBreakdown.unlinkedCount, expectedBreakdown.unlinkedCount);
    assert.deepEqual(focusSummary.cycleBreakdown.dormantObjective, expectedBreakdown.dormantObjective);

    // 8. analytics_get_cycle_pace Day 1 fallback + whyRows parity + target selection
    const paceDec22 = await callJsonTool(ctx.client, 'analytics_get_cycle_pace', {
      cycleId: 'cycle-dec-main',
      targetId: 'obj-dec-1',
      today: todayISO,
    });
    const directWhy = computeWhyRows(
      { kind: 'objective', krs: state.keyResults.filter((k) => k.objectiveId === 'obj-dec-1') },
      state.cycles.find((c) => c.id === 'cycle-dec-main')!,
      decSnap.span!,
      {
        tasks: state.tasks,
        history: state.history,
        habits: state.habits,
        reviews: state.reviews,
        focusDurationMinutes: state.settings.focusDuration,
      },
      todayISO,
      false,
    );
    assert.deepEqual(paceDec22.selectedTarget.whyRows, directWhy);
    assert.equal(paceDec22.unlinkedSessionsLastWeek, 1);

    // Day 1 fallback when current month (Feb 2027) has no cycle yet
    const febDay1Pace = await callJsonTool(ctx.client, 'analytics_get_cycle_pace', { today: '2027-02-01' });
    assert.equal(
      febDay1Pace.cycle.id,
      resolveCurrentCycle(state.cycles, state.objectives, parseDateKey('2027-02-01'))!.id,
    );

    // 9. analytics_list_weekly_reviews uses weekReviewState + cycleKRs countScoredEntries
    const reviewsList = await callJsonTool(ctx.client, 'analytics_list_weekly_reviews', {
      cycleId: 'cycle-dec-main',
      today: todayISO,
    });
    assert.equal(reviewsList.cycles.length, 1);
    const decWeeks = reviewsList.cycles[0].weeks;
    const w2 = decWeeks.find((w: { weekStart: string }) => w.weekStart === '2026-12-07');
    const w3 = decWeeks.find((w: { weekStart: string }) => w.weekStart === '2026-12-14');
    assert.equal(w2.reviewState, 'reviewed');
    assert.equal(w2.scoredCount, 2);
    assert.equal(w2.oneChange, 'Block 10am–11am daily for coding.');
    assert.equal(w3.reviewState, 'draft');
    assert.equal(w3.scoredCount, 1); // kr-tasks had confidence='not_set'

    // 10. analytics_get_week_review_context live-refreshes drafts vs flags stale completed reviews
    const draftCtx = await callJsonTool(ctx.client, 'analytics_get_week_review_context', {
      weekStart: '2026-12-14',
      today: todayISO,
    });
    const directGlance = computeWeekGlance({
      weekStart: '2026-12-14',
      weekEnd: '2026-12-20',
      todayStr: todayISO,
      cycleId: 'cycle-dec-main',
      tasks: state.tasks,
      history: state.history,
      habits: state.habits,
      keyResults: state.keyResults,
      objectives: state.objectives,
      cycles: state.cycles,
      reviews: state.reviews,
      focusDurationMinutes: state.settings.focusDuration,
    });
    assert.deepEqual(draftCtx.weekGlance, directGlance);
    assert.equal(draftCtx.reviewStatus, 'draft');
    assert.equal(draftCtx.hasStaleDerivedEntries, true);
    const refreshedTasksEntry = draftCtx.existingReview.entries.find((e: { keyResultId: string }) => e.keyResultId === 'kr-tasks');
    assert.equal(refreshedTasksEntry.previousValue, 0);
    assert.equal(refreshedTasksEntry.currentValue, 1);

    const completedCtx = await callJsonTool(ctx.client, 'analytics_get_week_review_context', {
      weekStart: '2026-12-07',
      today: todayISO,
    });
    assert.equal(completedCtx.reviewStatus, 'reviewed');
    assert.equal(completedCtx.hasStaleDerivedEntries, true);
    // Completed review keeps its historical snapshot values (not overwritten)
    assert.equal(completedCtx.existingReview.entries[0].previousValue, 99);

    // 11. Validation & lookup errors return clean isError: true results (with no structuredContent)
    const errorCalls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'focus_get_day_plan', args: { today: '2026-02-30' } },
      { name: 'focus_get_day_plan', args: { today: '2026-02-29' } },
      { name: 'focus_list_habits', args: { weekStart: '2026-12-15' } },
      { name: 'analytics_get_week_review_context', args: { weekStart: '2026-12-15' } },
      { name: 'analytics_get_week_review_context', args: { weekStart: '2026-12-14', cycleId: 'cycle-oct' } },
      { name: 'plan_list_objectives', args: { cycleId: 'does-not-exist' } },
      { name: 'plan_list_tasks', args: { cycleId: '   ' } },
      { name: 'plan_list_tasks', args: { keyResultId: 'missing-kr' } },
      { name: 'plan_list_tasks', args: { cycleId: 'cycle-dec-main', cycleScope: 'all' } },
      { name: 'analytics_get_cycle_pace', args: { cycleId: 'cycle-dec-main', targetId: 'kr-jan' } },
      { name: 'plan_get_task', args: { taskId: 'missing-task' } },
      { name: 'plan_get_task', args: { taskId: 'task-hours-1', notesMaxChars: 499 } },
      { name: 'plan_get_task', args: { taskId: 'task-hours-1', notesMaxChars: 32_001 } },
    ];
    for (const c of errorCalls) {
      const res = await ctx.client.callTool({ name: c.name, arguments: c.args });
      assert.equal(res.isError, true, `Expected isError for ${c.name}(${JSON.stringify(c.args)})`);
      assert.equal(res.structuredContent, undefined);
    }

    // Valid leap-day passes validation cleanly
    const leapRes = await callJsonTool(ctx.client, 'focus_get_day_plan', { today: '2024-02-29' });
    assert.equal(leapRes.today, '2024-02-29');

    // Plan UI value vs Progress effectiveValue & pagination/filter edge checks
    assert.ok('planUiValue' in krsById.get('kr-manual')!);
    assert.equal(krsById.get('kr-manual')?.planUiValue, 65);

    const pagedTasks1 = await callJsonTool(ctx.client, 'plan_list_tasks', { limit: 2, offset: 1, today: todayISO });
    assert.equal(pagedTasks1.total, 4);
    assert.equal(pagedTasks1.items.length, 2);
    assert.equal(pagedTasks1.hasMore, true);
    assert.equal(pagedTasks1.nextOffset, 3);

    const pagedEmpty = await callJsonTool(ctx.client, 'plan_list_tasks', { limit: 10, offset: 50, today: todayISO });
    assert.equal(pagedEmpty.items.length, 0);
    assert.equal(pagedEmpty.hasMore, false);
    assert.equal(pagedEmpty.nextOffset, null);

    const nonEmptyCycles = await callJsonTool(ctx.client, 'plan_list_cycles', { includeEmpty: false, today: todayISO });
    assert.ok(!nonEmptyCycles.cycles.some((c: { id: string }) => c.id === 'cycle-dec-empty'));

    const allReviews = await callJsonTool(ctx.client, 'analytics_list_weekly_reviews', {
      includeCyclesWithoutFinishedWeeks: true,
      today: todayISO,
    });
    const twinEmptyRev = allReviews.cycles.find((c: { cycle: { id: string } }) => c.cycle.id === 'cycle-dec-empty');
    const twinMainRev = allReviews.cycles.find((c: { cycle: { id: string } }) => c.cycle.id === 'cycle-dec-main');
    assert.equal(twinEmptyRev.isPrimaryCycle, false);
    assert.equal(twinMainRev.isPrimaryCycle, true);

    // 12. Prompts list, render, and validate arguments cleanly
    const promptsList = await ctx.client.listPrompts();
    assert.deepEqual(
      promptsList.prompts.map((p) => p.name).sort(),
      ['diagnose-behind-pace', 'plan-my-day', 'weekly-review-coach'],
    );
    const coachPrompt = await ctx.client.getPrompt({
      name: 'weekly-review-coach',
      arguments: { weekStart: '2026-12-14' },
    });
    assert.match((coachPrompt.messages[0]?.content as { text: string }).text, /analytics_get_week_review_context/);
    await assert.rejects(() => ctx.client.getPrompt({
      name: 'weekly-review-coach',
      arguments: { weekStart: '2026-12-15' },
    }));
    const dayPrompt = await ctx.client.getPrompt({
      name: 'plan-my-day',
      arguments: { focusNote: 'Low energy afternoon' },
    });
    assert.match((dayPrompt.messages[0]?.content as { text: string }).text, /Low energy afternoon/);
    const pacePrompt = await ctx.client.getPrompt({
      name: 'diagnose-behind-pace',
      arguments: { cycleId: 'cycle-dec-main' },
    });
    const pacePromptText = (pacePrompt.messages[0]?.content as { text: string }).text;
    assert.match(pacePromptText, /cycle-dec-main/);
    assert.match(pacePromptText, /plan_list_objectives/);
    await assert.rejects(() => ctx.client.getPrompt({
      name: 'diagnose-behind-pace',
      arguments: { cycleId: 'bad injection with spaces' },
    }));
  } finally {
    await ctx.cleanup();
  }
});

test('Edge cases: empty cycles schema consistency, orphan/future KRs, emoji surrogates, bad DailyRecord dates, 200 todos/comments cap', async () => {
  const emptyState = emptyAppState();
  const emptyCtx = await setupClient(emptyState);
  try {
    const emptyPace = await callJsonTool(emptyCtx.client, 'analytics_get_cycle_pace', { today: '2026-12-22' });
    assert.equal(emptyPace.cycle, null);
    assert.equal('snapshot' in emptyPace, false);
    assert.deepEqual(emptyPace.objectives, []);

    const missingTarget = await emptyCtx.client.callTool({
      name: 'analytics_get_cycle_pace',
      arguments: { targetId: 'any-id' },
    });
    assert.equal(missingTarget.isError, true);
    assert.equal(missingTarget.structuredContent, undefined);
  } finally {
    await emptyCtx.cleanup();
  }

  const edgeState = makeParityFixture();
  const futureTask = {
    id: 'task-jan-future',
    title: 'Future Jan task',
    estimatedPomodoros: 1,
    completedPomodoros: 0,
    isCompleted: false,
    createdAt: '2026-12-28T08:00:00.000Z',
    category: 'do' as const,
    bucket: 'backlog' as const,
    keyResultId: 'kr-jan',
  };
  const orphanEmojiTask = {
    id: 'task-orphan-emoji',
    title: `${'🚀'.repeat(160)}End`,
    description: `${'😀'.repeat(100)} tail`,
    estimatedPomodoros: 1,
    completedPomodoros: 0,
    isCompleted: false,
    createdAt: '2026-12-10T08:00:00.000Z',
    category: 'decide' as const,
    bucket: 'backlog' as const,
    keyResultId: 'deleted-kr-id',
    todos: Array.from({ length: 205 }, (_, i) => ({
      id: `td-${i}`,
      text: `Todo ${i}`,
      completed: false,
      createdAt: '2026-12-10T08:00:00.000Z',
    })),
    comments: Array.from({ length: 205 }, (_, i) => ({
      id: `cm-${i}`,
      text: `Comment ${i}`,
      createdAt: '2026-12-10T08:00:00.000Z',
    })),
  };
  edgeState.tasks.push(futureTask, orphanEmojiTask);
  // Add duplicate date + malformed startedAt + invalid DailyRecord date
  edgeState.history.push(
    {
      date: '2026-12-22',
      completedPomodoros: 1,
      totalFocusMinutes: 25,
      tasksCompleted: 0,
      sessions: Array.from({ length: 6 }, () => ({
        startedAt: 'not-a-timestamp',
        endedAt: 'also-bad',
        type: 'focus' as const,
        completed: true,
      })),
    },
    {
      date: '2026-12',
      completedPomodoros: 99,
      totalFocusMinutes: 999,
      tasksCompleted: 9,
      sessions: [],
    },
  );
  // Simulate closed cycle divergence between review snapshot and stored manual value
  edgeState.keyResults.find((k) => k.id === 'kr-manual')!.currentValue = 80;
  edgeState.reviews[0].entries.push({
    keyResultId: 'kr-manual',
    previousValue: 20,
    currentValue: 40,
    confidence: 'on_track',
  });

  const edgeCtx = await setupClient(edgeState);
  try {
    // Default plan_list_tasks includes future-cycle open task (task-jan-future) matching Plan UI openTasks
    const defaultActive = await callJsonTool(edgeCtx.client, 'plan_list_tasks', { today: '2026-12-22' });
    assert.equal(defaultActive.cycleScope, 'all');
    assert.ok(defaultActive.items.some((t: { id: string }) => t.id === 'task-jan-future'));

    // Explicit cycleScope: 'active_and_rolled_over' still excludes future-cycle task-jan-future
    const activeRolledOnly = await callJsonTool(edgeCtx.client, 'plan_list_tasks', {
      cycleScope: 'active_and_rolled_over',
      today: '2026-12-22',
    });
    assert.equal(activeRolledOnly.items.some((t: { id: string }) => t.id === 'task-jan-future'), false);

    // Future-cycle KR filter without explicit cycleScope defaults to 'all' so task-jan-future is returned
    const janTasks = await callJsonTool(edgeCtx.client, 'plan_list_tasks', {
      keyResultId: 'kr-jan',
      today: '2026-12-22',
    });
    assert.equal(janTasks.cycleScope, 'all');
    assert.equal(janTasks.items[0].id, 'task-jan-future');

    // Duplicate DailyRecord dates agree canonically across Focus Day plan, Focus Analytics, and UI helper
    const dupDayPlan = await callJsonTool(edgeCtx.client, 'focus_get_day_plan', { today: '2026-12-22' });
    assert.equal(dupDayPlan.completedToday, 2);
    assert.equal(getCompletedPomodorosToday(edgeState.history, parseDateKey('2026-12-22')), 2);

    // Orphan task preserves keyResultId + flags keyResultOrphan + never emits unpaired UTF-16 surrogates
    const orphanList = await callJsonTool(edgeCtx.client, 'plan_list_tasks', {
      keyResultId: 'deleted-kr-id',
      today: '2026-12-22',
    });
    assert.equal(orphanList.items[0].keyResultId, 'deleted-kr-id');
    assert.equal(orphanList.items[0].keyResultOrphan, true);
    const hasLoneHighSurrogate = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(s);
    assert.equal(hasLoneHighSurrogate(orphanList.items[0].title as string), false);
    assert.equal(hasLoneHighSurrogate(orphanList.items[0].notesPreview as string), false);

    // 200-item caps on todos/comments
    const orphanDetail = await callJsonTool(edgeCtx.client, 'plan_get_task', { taskId: 'task-orphan-emoji' });
    assert.equal(orphanDetail.keyResultOrphan, true);
    assert.equal(orphanDetail.todos.length, 200);
    assert.equal(orphanDetail.todosTotal, 205);
    assert.equal(orphanDetail.todosTruncated, true);
    assert.equal(orphanDetail.comments.length, 200);
    assert.equal(orphanDetail.commentsTotal, 205);
    assert.equal(orphanDetail.commentsTruncated, true);

    // Invalid history date dropped & duplicate date aggregated without NaN startedAt skew
    const focusSum = await callJsonTool(edgeCtx.client, 'analytics_get_focus_summary', {
      lookbackDays: 30,
      today: '2026-12-22',
    });
    assert.equal(focusSum.today.completedPomodoros, 2); // 1 + 1 merged cleanly for 2026-12-22
    const dec22Daily = focusSum.lookback.daily.filter((d: { date: string }) => d.date === '2026-12-22');
    assert.equal(dec22Daily.length, 1);
    assert.equal(focusSum.lookback.totalSessions, 7); // malformed '2026-12' (99) excluded
    const totalBucketStarts = (focusSum.lookback.focusWindowBuckets as Array<{ started: number }>)
      .reduce((sum, b) => sum + b.started, 0);
    assert.equal(totalBucketStarts, 6); // 6 valid focus sessions counted; 6 'not-a-timestamp' ignored

    // Direct check: 6 malformed startedAt strings with 0 valid sessions never unlock bestFocusWindow
    const badOnlyBest = computeBestFocusWindow(
      [{
        date: '2026-12-22',
        completedPomodoros: 0,
        totalFocusMinutes: 0,
        tasksCompleted: 0,
        sessions: Array.from({ length: 6 }, () => ({
          startedAt: 'not-a-timestamp',
          endedAt: 'also-bad',
          type: 'focus',
          completed: true,
        })),
      }],
      parseDateKey('2026-12-22'),
      30,
    );
    assert.equal(badOnlyBest.hasData, false);

    // On Dec 29 (Dec cycle closed), planUiValue=80 matches Plan Objectives while effectiveValue=40 reflects closed pace snapshot
    const dec29Obj = await callJsonTool(edgeCtx.client, 'plan_list_objectives', {
      cycleId: 'cycle-dec-main',
      today: '2026-12-29',
    });
    const krMan = dec29Obj.objectives[0].keyResults.find((k: { id: string }) => k.id === 'kr-manual');
    assert.equal(krMan.effectiveValue, 40);
    assert.equal(krMan.planUiValue, 80);
    assert.equal(krMan.storedCurrentValue, 80);
    assert.notEqual(krMan.effectiveValue, krMan.planUiValue);
  } finally {
    await edgeCtx.cleanup();
  }

  // Zero-KR objective cycle matches ObjectivesProgressTab by returning selectedTarget: null unless targetId passed
  const zeroKrState = emptyAppState();
  zeroKrState.cycles = [{ id: 'c0', name: 'Dec 2026', month: 11, year: 2026, isActive: true, createdAt: '2026-12-01' }];
  zeroKrState.objectives = [{ id: 'o0', cycleId: 'c0', title: 'Obj without KRs', order: 0, createdAt: '2026-12-01' }];
  const zeroCtx = await setupClient(zeroKrState);
  try {
    const zeroPace = await callJsonTool(zeroCtx.client, 'analytics_get_cycle_pace', { today: '2026-12-15' });
    assert.equal(zeroPace.selectedTarget, null);
    const explicitPace = await callJsonTool(zeroCtx.client, 'analytics_get_cycle_pace', {
      targetId: 'o0',
      today: '2026-12-15',
    });
    assert.equal(explicitPace.selectedTarget?.id, 'o0');
  } finally {
    await zeroCtx.cleanup();
  }
});

test('Bounds enforcement: limit max 100 and lookbackDays max 90', async () => {
  const state = emptyAppState();
  const ctx = await setupClient(state);
  try {
    const tooHighLimit = await ctx.client.callTool({
      name: 'plan_list_tasks',
      arguments: { limit: 101 },
    });
    assert.equal(tooHighLimit.isError, true);

    const tooHighLookback = await ctx.client.callTool({
      name: 'analytics_get_focus_summary',
      arguments: { lookbackDays: 91 },
    });
    assert.equal(tooHighLookback.isError, true);
  } finally {
    await ctx.cleanup();
  }
});

test('Size budgets and privacy: 2 MiB IDs stay correlated & compact, huge payloads return isError, and dataPath is never disclosed', async () => {
  const bombState = emptyAppState();
  const hugeId = `task-${'z'.repeat(2 * 1024 * 1024)}`;
  const hugeCreated = `2026-12-01T00:00:00.000Z-${'y'.repeat(100_000)}`;
  bombState.cycles = [{ id: 'c1', name: 'Dec', month: 11, year: 2026, isActive: true, createdAt: '2026-12-01' }];
  bombState.objectives = [{ id: 'o1', cycleId: 'c1', title: 'Obj', order: 0, createdAt: '2026-12-01' }];
  bombState.tasks = [{
    id: hugeId,
    title: 'Huge ID task',
    estimatedPomodoros: 1,
    completedPomodoros: 0,
    isCompleted: false,
    createdAt: hugeCreated,
    category: 'do',
    bucket: 'today',
  }];

  const ctx = await setupClient(bombState);
  try {
    const dir = path.dirname(ctx.dataPath);
    const listRaw = await ctx.client.callTool({ name: 'plan_list_tasks', arguments: { today: '2026-12-15' } });
    assert.notEqual(listRaw.isError, true);
    const rawText = (listRaw.content as Array<{ text: string }>)[0].text;
    assert.ok(rawText.length < 20_000, `Expected compact payload, got ${rawText.length} chars`);
    assert.equal(rawText.includes(dir), false, 'Tool output must not leak local directory path');

    const parsed = JSON.parse(rawText) as { items: Array<{ id: string }>; dataPath?: unknown };
    assert.equal('dataPath' in parsed, false, 'Tool output must omit dataPath');
    const detail = await callJsonTool(ctx.client, 'plan_get_task', { taskId: parsed.items[0].id });
    assert.equal(detail.title, 'Huge ID task');
  } finally {
    await ctx.cleanup();
  }

  // Stuffed review payload (> 200 KiB serialized JSON) fails cleanly with isError: true
  const bloated = makeParityFixture();
  bloated.reviews = [{
    id: 'rev-stuffed',
    weekStartDate: '2026-12-14',
    weekEndDate: '2026-12-20',
    cycleId: 'cycle-dec-main',
    completedAt: '2026-12-21T08:00:00.000Z',
    reflection: 'r'.repeat(2000),
    entries: Array.from({ length: 100 }, (_, i) => ({
      keyResultId: `kr-x-${i}`,
      previousValue: 0,
      currentValue: 1,
      confidence: 'on_track' as const,
      note: 'n'.repeat(1000),
    })),
    prompts: Array.from({ length: 30 }, (_, i) => ({
      id: `p-${i}`,
      type: 'free' as const,
      text: `Prompt ${i}`,
      answer: 'a'.repeat(4000),
    })),
    pomodoroStats: { totalPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0, pomodorosByKeyResult: {} },
  }];
  const bloatCtx = await setupClient(bloated);
  try {
    const bloatRes = await bloatCtx.client.callTool({
      name: 'analytics_get_week_review_context',
      arguments: { weekStart: '2026-12-14', today: '2026-12-22' },
    });
    assert.equal(bloatRes.isError, true);
    assert.match((bloatRes.content as Array<{ text: string }>)[0].text, /budget|size|exceeds/i);
  } finally {
    await bloatCtx.cleanup();
  }
});

test('MCP tool and prompt catalog matches live tools/list and prompts/list 1-to-1 and enforces permission state rules', async () => {
  const ctx = await setupClient(makeParityFixture());
  try {
    const listedTools = await ctx.client.listTools();
    const listedPrompts = await ctx.client.listPrompts();

    assert.equal(MCP_TOOL_CATALOG.length, 30);
    assert.equal(listedTools.tools.length, MCP_TOOL_CATALOG.length);
    assert.equal(MCP_PROMPT_CATALOG.length, 3);
    assert.equal(listedPrompts.prompts.length, MCP_PROMPT_CATALOG.length);

    // Unique names and domain metadata integrity.
    const catalogToolNames = MCP_TOOL_CATALOG.map((t) => t.name);
    assert.equal(new Set(catalogToolNames).size, MCP_TOOL_CATALOG.length, 'Duplicate tool name in catalog');
    const domainIds = new Set(MCP_TOOL_DOMAINS.map((d) => d.id));
    for (const tool of MCP_TOOL_CATALOG) {
      assert.ok(domainIds.has(tool.domain), `Unknown domain ${tool.domain} for ${tool.name}`);
      assert.ok(tool.name.startsWith(`${tool.domain}_`), `Domain mismatch for ${tool.name}: ${tool.domain}`);
      assert.equal(
        tool.access === 'delete',
        tool.name.includes('_delete_'),
        `Delete classification mismatch for ${tool.name}`,
      );
      assert.ok(tool.summary.trim().length > 0, `Empty summary for ${tool.name}`);
      assert.equal(tool.title.includes('—'), false, `Prose em-dash in title of ${tool.name}`);
      assert.equal(tool.summary.includes('—'), false, `Prose em-dash in summary of ${tool.name}`);
      if (tool.note) {
        assert.equal(tool.note.includes('—'), false, `Prose em-dash in note of ${tool.name}`);
      }
    }

    const conditionalDeleteTools = MCP_TOOL_CATALOG
      .filter((t) => t.requiresDeleteForSubActions)
      .map((t) => t.name)
      .sort();
    assert.deepEqual(conditionalDeleteTools, ['focus_update_day_plan', 'plan_update_task']);
    for (const name of conditionalDeleteTools) {
      const entry = MCP_TOOL_CATALOG.find((t) => t.name === name);
      assert.ok(entry?.note && entry.note.trim().length > 0, `Missing conditional delete note for ${name}`);
    }

    // 1-to-1 tool name, title, and access parity via (readOnlyHint, destructiveHint) tuple.
    const catalogByTool = new Map(MCP_TOOL_CATALOG.map((t) => [t.name, t]));
    for (const serverTool of listedTools.tools) {
      const entry = catalogByTool.get(serverTool.name);
      assert.ok(entry, `Server tool missing from MCP_TOOL_CATALOG: ${serverTool.name}`);
      assert.equal(entry.title, serverTool.title, `Title mismatch for ${serverTool.name}`);

      const readOnly = serverTool.annotations?.readOnlyHint === true;
      const destructive = serverTool.annotations?.destructiveHint === true;
      let expectedAccess: 'read' | 'write' | 'delete';
      if (readOnly && !destructive) expectedAccess = 'read';
      else if (!readOnly && !destructive) expectedAccess = 'write';
      else if (!readOnly && destructive) expectedAccess = 'delete';
      else assert.fail(`Unexpected annotation tuple for ${serverTool.name}: (${readOnly}, ${destructive})`);
      assert.equal(entry.access, expectedAccess, `Access mismatch for ${serverTool.name}`);
    }

    // 1-to-1 prompt name and title parity.
    const catalogPromptNames = MCP_PROMPT_CATALOG.map((p) => p.name);
    assert.equal(new Set(catalogPromptNames).size, MCP_PROMPT_CATALOG.length, 'Duplicate prompt name in catalog');
    const catalogByPrompt = new Map(MCP_PROMPT_CATALOG.map((p) => [p.name, p]));
    for (const serverPrompt of listedPrompts.prompts) {
      const entry = catalogByPrompt.get(serverPrompt.name);
      assert.ok(entry, `Server prompt missing from MCP_PROMPT_CATALOG: ${serverPrompt.name}`);
      assert.equal(entry.title, serverPrompt.title, `Title mismatch for prompt ${serverPrompt.name}`);
      assert.ok(entry.summary.trim().length > 0, `Empty summary for prompt ${serverPrompt.name}`);
      assert.equal(entry.title.includes('—'), false, `Prose em-dash in title of prompt ${serverPrompt.name}`);
      assert.equal(entry.summary.includes('—'), false, `Prose em-dash in summary of prompt ${serverPrompt.name}`);
    }

    // Pure permission and lifecycle state machine checks.
    const readOnly = summarizeMcpCatalog({
      serverPhase: 'running',
      allowRead: true,
      allowWrite: false,
      deleteState: 'disabled',
    });
    assert.equal(readOnly.activeTools, 10);
    assert.equal(readOnly.activePrompts, 3);
    assert.equal(readOnly.hasUnknownDeleteCount, false);

    const writeOnly = summarizeMcpCatalog({
      serverPhase: 'running',
      allowRead: false,
      allowWrite: true,
      deleteState: 'enabled',
    });
    assert.equal(writeOnly.activeTools, 20);
    assert.equal(writeOnly.activePrompts, 0);

    const deleteUnknown = summarizeMcpCatalog({
      serverPhase: 'running',
      allowRead: true,
      allowWrite: true,
      deleteState: 'unknown',
    });
    assert.equal(deleteUnknown.activeTools, 24);
    assert.equal(deleteUnknown.hasUnknownDeleteCount, true);
    assert.equal(deleteUnknown.byAccess.delete.unknown, true);
    assert.equal(
      getToolRuntimeState('delete', {
        serverPhase: 'running',
        allowRead: true,
        allowWrite: true,
        deleteState: 'unknown',
      }),
      'unknown',
    );

    // Rust short-circuits delete to denied when allowWrite is false even if bridge status is unknown.
    assert.equal(
      getAccessPermissionState('delete', {
        allowRead: true,
        allowWrite: false,
        deleteState: 'unknown',
      }),
      'denied',
    );
    assert.match(
      getToolStateReason('delete', {
        serverPhase: 'running',
        allowRead: true,
        allowWrite: false,
        deleteState: 'disabled',
      }),
      /Allow AI edits.*Allow AI to delete items/,
    );

    assert.equal(
      getToolRuntimeState('read', {
        serverPhase: 'checking',
        allowRead: true,
        allowWrite: false,
        deleteState: 'disabled',
      }),
      'unknown',
    );
    assert.equal(
      getToolRuntimeState('read', {
        serverPhase: 'starting',
        allowRead: true,
        allowWrite: false,
        deleteState: 'disabled',
      }),
      'starting',
    );
    assert.equal(
      getToolRuntimeState('read', {
        serverPhase: 'stopping',
        allowRead: true,
        allowWrite: false,
        deleteState: 'disabled',
      }),
      'stopping',
    );
    assert.equal(
      getToolRuntimeState('read', {
        serverPhase: 'unknown',
        allowRead: true,
        allowWrite: false,
        deleteState: 'disabled',
      }),
      'unknown',
    );
    assert.equal(getToolStateLabel('active'), 'Active');
    assert.equal(getToolStateLabel('blocked'), 'Off');
    assert.equal(getToolStateLabel('ready'), 'On start');
    assert.equal(getToolStateLabel('off'), 'Off');
    assert.equal(getToolStateLabel('starting'), 'Starting');
    assert.equal(getToolStateLabel('stopping'), 'Stopping');
    assert.equal(getToolStateLabel('unknown'), 'Unknown');

    const updatePlan = MCP_TOOL_CATALOG.find((t) => t.name === 'focus_update_day_plan')!;
    assert.equal(matchesCatalogQuery(updatePlan, 'reset_auto'), true);
    assert.equal(matchesCatalogQuery(updatePlan, 'weekly-review'), false);
    assert.equal(matchesCatalogQuery(MCP_PROMPT_CATALOG[0], 'one change'), true);
    assert.equal(
      MCP_TOOLS_BY_DOMAIN.focus.length +
        MCP_TOOLS_BY_DOMAIN.plan.length +
        MCP_TOOLS_BY_DOMAIN.analytics.length,
      MCP_TOOL_CATALOG.length,
    );
    assert.deepEqual(MCP_TOOLS_BY_DOMAIN.focus.map((t) => t.name), MCP_TOOL_CATALOG.filter((t) => t.domain === 'focus').map((t) => t.name));
    assert.deepEqual(MCP_TOOLS_BY_DOMAIN.plan.map((t) => t.name), MCP_TOOL_CATALOG.filter((t) => t.domain === 'plan').map((t) => t.name));
    assert.deepEqual(MCP_TOOLS_BY_DOMAIN.analytics.map((t) => t.name), MCP_TOOL_CATALOG.filter((t) => t.domain === 'analytics').map((t) => t.name));
  } finally {
    await ctx.cleanup();
  }
});
