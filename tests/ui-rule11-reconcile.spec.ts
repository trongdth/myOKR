import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';

const FROZEN_MS = Date.UTC(2026, 0, 15, 9, 0, 0); // Thursday 2026-01-15
const SHOT_DIR = process.env.BRIDGE_SCREENSHOT_DIR || '';

async function maybeCapture(page: Page, filename: string, targetSelector?: string): Promise<void> {
  if (!SHOT_DIR) return;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const outPath = path.join(SHOT_DIR, filename);
  if (targetSelector) {
    await page.locator(targetSelector).screenshot({ path: outPath });
  } else {
    await page.screenshot({ path: outPath, fullPage: false });
  }
}

async function seedAppState(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await window.__updateAutomergeDoc!('Seed UI reconciliation test', (d: any) => {
      d.cycles = [
        {
          id: 'c-jan',
          name: 'January 2026',
          month: 0,
          year: 2026,
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ];
      d.objectives = [
        {
          id: 'o-1',
          cycleId: 'c-jan',
          title: 'Launch MCP Write Bridge',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ];
      d.keyResults = [
        {
          id: 'kr-1',
          objectiveId: 'o-1',
          title: 'Ship verified tools',
          targetValue: 100,
          currentValue: 25,
          unit: '%',
          confidence: 'on_track',
          completionMode: 'manual',
          order: 0,
          createdAt: '2026-01-02T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      ];
      d.habits = [
        {
          id: 'h-1',
          name: 'Morning architecture review',
          status: 'in_progress',
          ticks: ['2026-01-14'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-14T00:00:00.000Z',
        },
      ];
      d.tasks = [
        {
          id: 't-1',
          title: 'Audit loopback transport',
          description: 'Initial notes from desktop.',
          estimatedPomodoros: 3,
          completedPomodoros: 0,
          isCompleted: false,
          bucket: 'today',
          category: 'do',
          keyResultId: 'kr-1',
          todos: [],
          comments: [],
          createdAt: '2026-01-02T00:00:00.000Z',
          updatedAt: '2026-01-10T00:00:00.000Z',
        },
        {
          id: 't-2',
          title: 'Write Rule-11 modal tests',
          estimatedPomodoros: 2,
          completedPomodoros: 0,
          isCompleted: false,
          bucket: 'this_week',
          category: 'decide',
          keyResultId: 'kr-1',
          todos: [],
          comments: [],
          createdAt: '2026-01-03T00:00:00.000Z',
          updatedAt: '2026-01-10T00:00:00.000Z',
        },
      ];
      d.history = [
        {
          date: '2026-01-07',
          completedPomodoros: 2,
          totalFocusMinutes: 50,
          tasksCompleted: 0,
          sessions: [],
        },
      ];
      d.reviews = [];
      d.settings = {
        focusDuration: 25,
        shortBreakDuration: 5,
        longBreakDuration: 15,
        pomosBeforeLongBreak: 4,
        autoStartBreaks: false,
        autoStartFocus: false,
        ambientPreset: 'none',
      };
    });
    window.dispatchEvent(new CustomEvent('myokr-data-synced'));
  });
}

test.describe('Rule 11 UI Live Sync & Modal Reconciliation', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript((ms) => {
      const RealDate = Date;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Date = class extends RealDate {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        constructor(...args: any[]) { super(...(args.length ? args : [ms])); }
        static now() { return ms; }
      } as unknown as DateConstructor;
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
      window.localStorage.setItem('myokr_mcp_allow_delete', 'true');
    }, FROZEN_MS);

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });
    await seedAppState(page);
  });

  test('Day plan, Tasks, and Objectives update live from MCP bridge writes without reload', async ({ page }) => {
    await page.locator('[title="Day plan"]').first().click();
    await expect(page.locator('text=Audit loopback transport')).toBeVisible();

    await page.evaluate(async () => {
      const dispatch = window.__dispatchMockMcpBridgeRequest!;
      const dl = Date.now() + 10_000;
      await dispatch({
        requestId: 'ui-1',
        deadlineEpochMs: dl,
        kind: 'write',
        op: 'focus_update_day_plan',
        params: { action: 'pin_first', taskIds: ['t-2'] },
      });
      await dispatch({
        requestId: 'ui-2',
        deadlineEpochMs: dl,
        kind: 'write',
        op: 'focus_set_habit_tick',
        params: { habitId: 'h-1', date: '2026-01-15', ticked: true },
      });
    });

    await expect(page.locator('text=Write Rule-11 modal tests')).toBeVisible();
    await page.waitForTimeout(250);
    await maybeCapture(page, 'day-plan-after-mcp-update.png');

    await page.locator('[title="Plan"]').first().click();
    await page.locator('[title="Objectives"]').first().click();
    await page.evaluate(async () => {
      const dispatch = window.__dispatchMockMcpBridgeRequest!;
      const dl = Date.now() + 10_000;
      const objRes = await dispatch({
        requestId: 'ui-3',
        deadlineEpochMs: dl,
        kind: 'write',
        op: 'plan_create_objective',
        params: { cycleId: 'c-jan', title: 'Automate Agent Workflows', reward: 'Friday espresso' },
      });
      const objId = (objRes.data as any).objective.id;
      await dispatch({
        requestId: 'ui-4',
        deadlineEpochMs: dl,
        kind: 'write',
        op: 'plan_create_key_result',
        params: {
          objectiveId: objId,
          title: 'Zero split-brain sync failures',
          targetValue: 5,
          completionMode: 'completed_tasks',
        },
      });
      await dispatch({
        requestId: 'ui-5',
        deadlineEpochMs: dl,
        kind: 'write',
        op: 'plan_create_task',
        params: { title: 'Verify 30 MCP tools live', bucket: 'today', category: 'do', estimatedPomodoros: 2 },
      });
    });

    await expect(page.locator('text=Automate Agent Workflows')).toBeVisible();
    await expect(page.locator('text=Zero split-brain sync failures')).toBeVisible();
    await page.waitForTimeout(250);
    await maybeCapture(page, 'tasks-and-okrs-live-sync.png');

    await page.locator('[title="Tasks"]').first().click();
    await expect(page.locator('text=Verify 30 MCP tools live')).toBeVisible();
  });

  test('TaskDetailModal preserves dirty edits with external notice, auto-closes on external delete, and PlanDayModal shows re-rank notice', async ({ page }) => {
    await page.locator('[title="Plan"]').first().click();
    await page.locator('[title="Tasks"]').first().click();
    await expect(page.locator('text=Audit loopback transport')).toBeVisible();

    // Open TaskDetailModal for t-1 and dirty Notes
    await page.locator('text=Audit loopback transport').first().click();
    const modal = page.locator('.task-detail-panel');
    await expect(modal).toBeVisible();
    await modal.locator('.notes-edit-btn').click();
    const textarea = modal.locator('.notes-textarea');
    await textarea.fill('My unsaved local edits in progress');

    // External MCP update on t-1 notes triggers inline notice without overwriting textarea
    await page.evaluate(async () => {
      await window.__dispatchMockMcpBridgeRequest!({
        requestId: 'modal-1',
        deadlineEpochMs: Date.now() + 10_000,
        kind: 'write',
        op: 'plan_update_task',
        params: { taskId: 't-1', notes: 'Updated notes written by MCP bridge.' },
      });
    });

    await expect(modal.locator('.external-update-notice')).toContainText(
      'Updated externally. Saving will replace recent changes.',
    );
    await expect(textarea).toHaveValue('My unsaved local edits in progress');
    await maybeCapture(page, 'task-detail-external-update-notice.png');

    await page.setViewportSize({ width: 860, height: 800 });
    await page.waitForTimeout(150);
    await maybeCapture(page, 'task-detail-external-update-notice-860.png');
    await page.setViewportSize({ width: 1280, height: 800 });

    // External delete closes TaskDetailModal cleanly
    await page.evaluate(async () => {
      await window.__dispatchMockMcpBridgeRequest!({
        requestId: 'modal-2',
        deadlineEpochMs: Date.now() + 10_000,
        kind: 'write',
        op: 'plan_delete_task',
        params: { taskId: 't-1', confirm: true },
      });
    });
    await expect(modal).toHaveCount(0);

    // Open PlanDayModal on Day plan and create a task externally -> shows re-rank notice
    await page.locator('[title="Day plan"]').first().click();
    await page.locator('.focus-plan-day-btn').click();
    const planModal = page.locator('.planday-modal');
    await expect(planModal).toBeVisible();

    await page.evaluate(async () => {
      await window.__dispatchMockMcpBridgeRequest!({
        requestId: 'modal-3',
        deadlineEpochMs: Date.now() + 10_000,
        kind: 'write',
        op: 'plan_create_task',
        params: { title: 'Urgent External Priority', bucket: 'today', category: 'do', estimatedPomodoros: 1 },
      });
    });

    const syncNotice = planModal.locator('.planday-sync-notice');
    await expect(syncNotice).toContainText('Tasks changed. Re-rank to refresh.');
    await expect(planModal).toHaveCSS('opacity', '1');
    await page.waitForTimeout(300);
    await maybeCapture(page, 'plan-day-modal-external-notice.png');

    await syncNotice.locator('.planday-sync-refresh-btn').click();
    await expect(syncNotice).toHaveCount(0);
    await expect(planModal.locator('text=Urgent External Priority')).toBeVisible();
  });

  test('ReviewWizard merges external draft updates per item without losing dirty reflection or resurrecting deleted draft', async ({ page }) => {
    await page.locator('[title="Progress"]').first().click();
    await page.locator('[title="Weekly review"]').first().click();
    await expect(page.locator('.review-wizard')).toBeVisible();

    // Advance to Step 2 ("Score key results") then Step 3 ("Reflect")
    await page.getByRole('button', { name: /Score key results/i }).click();
    await page.getByRole('button', { name: /Reflect/i }).click();

    const oneChangeInput = page.locator('.review-wizard textarea, .review-wizard input[type="text"]').first();
    await expect(oneChangeInput).toBeVisible();
    await oneChangeInput.fill('User typed reflection stays intact');

    // External MCP saves a score entry on kr-1 AND another prompt while user has edited One change
    await page.evaluate(async () => {
      await window.__dispatchMockMcpBridgeRequest!({
        requestId: 'rev-1',
        deadlineEpochMs: Date.now() + 10_000,
        kind: 'write',
        op: 'analytics_save_review_draft',
        params: {
          weekStart: '2026-01-05',
          cycleId: 'c-jan',
          entries: [{ keyResultId: 'kr-1', currentValue: 60, confidence: 'at_risk' }],
          prompts: [
            { id: 'ext-free-1', type: 'free', text: 'External AI takeaway', answer: 'Pomodoro completion rose in afternoon slots.' },
          ],
        },
      });
    });

    await expect(oneChangeInput).toHaveValue('User typed reflection stays intact');
    await expect(page.locator('text=External AI takeaway')).toBeVisible();
    await maybeCapture(page, 'review-wizard-live-rebase.png');

    // External draft deletion resets cleanly without resurrecting stale draft
    await page.evaluate(async () => {
      await window.__dispatchMockMcpBridgeRequest!({
        requestId: 'rev-2',
        deadlineEpochMs: Date.now() + 10_000,
        kind: 'write',
        op: 'analytics_delete_review_draft',
        params: { weekStart: '2026-01-05', confirm: true },
      });
    });

    await page.waitForTimeout(300);
    const revCount = await page.evaluate(async () => {
      const doc = await window.__getAutomergeDoc!();
      return (doc.reviews ?? []).length;
    });
    expect(revCount).toBe(0);
  });
});
