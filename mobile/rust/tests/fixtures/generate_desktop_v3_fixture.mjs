#!/usr/bin/env node
/**
 * Generates and verifies the Desktop @automerge/automerge v3 cross-platform
 * fixture binary used by mobile/rust tests (RFC 0009).
 *
 * Usage:
 *   node mobile/rust/tests/fixtures/generate_desktop_v3_fixture.mjs
 *   node mobile/rust/tests/fixtures/generate_desktop_v3_fixture.mjs --verify <path-to-binary>
 */
import * as Automerge from '@automerge/automerge';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = resolve(__dirname, 'desktop_v3_fixture.automerge');

function generateFixture() {
  const actor = '11'.repeat(16);
  const doc = Automerge.change(
    Automerge.init({ actor }),
    'Seed Desktop v3 cross-platform fixture',
    (d) => {
      d.cycles = [
        {
          id: 'cycle-2026-08',
          name: 'August 2026',
          month: 7,
          year: 2026,
          isActive: true,
          createdAt: '2026-08-01T00:00:00.000Z',
        },
      ];
      d.objectives = [
        {
          id: 'obj-1',
          cycleId: 'cycle-2026-08',
          title: 'Ship Mobile CRDT Core 🍅🚀',
          description: 'Hoàn thành tài liệu và đồng bộ 2 chiều với Desktop',
          reward: 'Weekend coffee trip',
          order: 0,
          createdAt: '2026-08-01T01:00:00.000Z',
        },
      ];
      d.keyResults = [
        {
          id: 'kr-1',
          objectiveId: 'obj-1',
          title: 'Zero string corruption',
          targetValue: 10,
          currentValue: 4,
          unit: 'tasks',
          confidence: 'on_track',
          completionMode: 'completed_tasks',
          order: 0,
          createdAt: '2026-08-01T01:00:00.000Z',
          updatedAt: '2026-08-05T10:00:00.000Z',
        },
        {
          id: 'kr-2',
          objectiveId: 'obj-1',
          title: 'Daily reading habit',
          targetValue: 20,
          currentValue: 0,
          unit: 'ticks',
          confidence: 'not_set',
          completionMode: 'habit',
          habitId: 'habit-1',
          order: 1,
          createdAt: '2026-08-01T01:00:00.000Z',
          updatedAt: '2026-08-05T10:00:00.000Z',
        },
      ];
      d.reviews = [
        {
          id: 'rev-2026-08-03',
          weekStartDate: '2026-08-03',
          weekEndDate: '2026-08-09',
          cycleId: 'cycle-2026-08',
          completedAt: '2026-08-10T09:00:00.000Z',
          reflection: 'Strong momentum all week 👨‍👩‍👧‍👦',
          entries: [
            {
              keyResultId: 'kr-1',
              previousValue: 1,
              currentValue: 4,
              confidence: 'on_track',
              note: 'Landed core Rust engine',
            },
          ],
          prompts: [
            {
              id: 'prompt-one-change',
              type: 'one_change',
              text: 'One change for next week?',
              answer: 'Protect 2h morning focus block',
            },
          ],
          pomodoroStats: {
            totalPomodoros: 6,
            totalFocusMinutes: 150,
            tasksCompleted: 2,
            pomodorosByKeyResult: { 'kr-1': 6 },
          },
        },
      ];
      d.habits = [
        {
          id: 'habit-1',
          name: 'Read 20 pages',
          status: 'in_progress',
          ticks: ['2026-08-01', '2026-08-03'],
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-03T12:00:00.000Z',
        },
      ];
      d.tasks = [
        {
          id: 'task-1',
          title: 'Write ObjType::Text codec 🍅',
          description: 'Line 1\nHoàn thành tài liệu 👨‍👩‍👧‍👦',
          todos: [
            {
              id: 'todo-1',
              text: 'Verify UTF-8 + emoji',
              completed: false,
              createdAt: '2026-08-02T08:00:00.000Z',
            },
          ],
          comments: [
            {
              id: 'comment-1',
              text: 'Must match Desktop v3',
              createdAt: '2026-08-02T09:00:00.000Z',
            },
          ],
          estimatedPomodoros: 3,
          completedPomodoros: 1,
          isCompleted: false,
          createdAt: '2026-08-02T08:00:00.000Z',
          updatedAt: '2026-08-05T10:00:00.000Z',
          category: 'do',
          bucket: 'today',
          dueDate: '2026-08-15',
          keyResultId: 'kr-1',
        },
        {
          id: 'task-empty-desc',
          title: 'Empty description task',
          description: '',
          estimatedPomodoros: 1,
          completedPomodoros: 0,
          isCompleted: false,
          createdAt: '2026-08-02T08:05:00.000Z',
          category: 'decide',
          bucket: 'backlog',
        },
      ];
      d.history = [
        {
          date: '2026-08-05',
          completedPomodoros: 1,
          totalFocusMinutes: 25,
          tasksCompleted: 0,
          sessions: [
            {
              startedAt: '2026-08-05T09:00:00.000Z',
              endedAt: '2026-08-05T09:25:00.000Z',
              type: 'focus',
              taskId: 'task-1',
              completed: true,
            },
          ],
        },
      ];
      d.settings = {
        focusDuration: 25,
        shortBreakDuration: 5,
        longBreakDuration: 15,
        pomosBeforeLongBreak: 4,
        autoStartBreaks: true,
        autoStartFocus: true,
        ambientPreset: 'rain',
        customTheme: 'obsidian',
      };
      d.walkthroughState = 'seen';
      d.timerState = null;
      d.futureNotes = [{ id: 'fn-1', text: 'Unknown future key preserved' }];
    },
  );

  const bytes = Automerge.save(doc);
  writeFileSync(FIXTURE_PATH, bytes);
  console.log(`Wrote Desktop v3 fixture (${bytes.length} bytes) to ${FIXTURE_PATH}`);
}

function assertNoImmutableStrings(value, path = '$') {
  if (value === null || value === undefined) return;
  if (Automerge.isImmutableString(value)) {
    throw new Error(`Found Automerge.ImmutableString at ${path}: ${String(value)}`);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoImmutableStrings(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      assertNoImmutableStrings(v, `${path}.${k}`);
    }
  }
}

function verifyRoundTrip(binaryPath) {
  const raw = readFileSync(binaryPath);
  const doc = Automerge.load(new Uint8Array(raw));
  assertNoImmutableStrings(doc);

  // Verify every known string is a plain JS string, not a char array or ImmutableString.
  if (!Array.isArray(doc.tasks) || doc.tasks.length === 0) {
    throw new Error('Expected non-empty tasks array in verified binary');
  }
  for (const t of doc.tasks) {
    if (typeof t.id !== 'string' || typeof t.title !== 'string') {
      throw new Error(`Task id/title not plain JS string: ${JSON.stringify(t)}`);
    }
  }
  if (typeof doc.walkthroughState !== 'string') {
    throw new Error(`walkthroughState is not plain JS string: ${typeof doc.walkthroughState}`);
  }
  if (Array.isArray(doc.habits)) {
    for (const h of doc.habits) {
      if (typeof h.name !== 'string') {
        throw new Error(`Habit name is not plain JS string: ${typeof h.name}`);
      }
      for (const tick of h.ticks ?? []) {
        if (typeof tick !== 'string') {
          throw new Error(`Habit tick is not plain JS string: ${typeof tick}`);
        }
      }
    }
  }

  // Also test concurrent Desktop edit + merge on top of the Rust-mutated binary.
  const desktopBranch = Automerge.change(Automerge.clone(doc), (d) => {
    d.tasks[0].title = `${d.tasks[0].title} [desktop]`;
  });
  const merged = Automerge.merge(Automerge.clone(doc), desktopBranch);
  assertNoImmutableStrings(merged);
  console.log(`Verified ${binaryPath}: zero ImmutableStrings, valid Desktop v3 merge.`);
}

const args = process.argv.slice(2);
if (args[0] === '--verify') {
  if (!args[1]) {
    console.error('Usage: --verify <path-to-automerge-binary>');
    process.exit(1);
  }
  verifyRoundTrip(resolve(args[1]));
} else {
  generateFixture();
}
