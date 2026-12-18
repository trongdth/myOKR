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

async function dispatchOk(
  page: Page,
  req: { requestId: string; kind: 'read' | 'write'; op: string; params: Record<string, unknown> },
): Promise<any> {
  const res = await page.evaluate(async (payload) => {
    return await window.__dispatchMockMcpBridgeRequest!({
      ...payload,
      deadlineEpochMs: Date.now() + 10_000,
    });
  }, req);
  expect(res, `Bridge call ${req.op} (${req.requestId}) failed: ${JSON.stringify(res)}`).toMatchObject({ ok: true });
  return res.data;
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
    }, FROZEN_MS);

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });
    await page.evaluate(() => window.__setMockMcpDeleteEnabled!(true));
    await page.waitForFunction(() =>
      Boolean(window.__dispatchMockMcpBridgeRequest) &&
      (window.__tauriInvokes ?? []).includes('mcp_webview_ready'),
    );
    await seedAppState(page);
  });

  test('Day plan, Tasks, and Objectives update live from MCP bridge writes without reload', async ({ page }) => {
    await page.locator('[title="Day plan"]').first().click();
    await expect(page.locator('text=Audit loopback transport')).toBeVisible();

    await dispatchOk(page, {
      requestId: 'ui-1',
      kind: 'write',
      op: 'focus_update_day_plan',
      params: { action: 'pin_first', taskIds: ['t-2'] },
    });
    await dispatchOk(page, {
      requestId: 'ui-2',
      kind: 'write',
      op: 'focus_set_habit_tick',
      params: { habitId: 'h-1', date: '2026-01-15', ticked: true },
    });

    await expect(page.locator('text=Write Rule-11 modal tests')).toBeVisible();
    await page.waitForTimeout(250);
    await maybeCapture(page, 'day-plan-after-mcp-update.png');

    await page.locator('[title="Plan"]').first().click();
    await page.locator('[title="Objectives"]').first().click();
    const objData = await dispatchOk(page, {
      requestId: 'ui-3',
      kind: 'write',
      op: 'plan_create_objective',
      params: { cycleId: 'c-jan', title: 'Automate Agent Workflows', reward: 'Friday espresso' },
    });
    await dispatchOk(page, {
      requestId: 'ui-4',
      kind: 'write',
      op: 'plan_create_key_result',
      params: {
        objectiveId: objData.objective.id,
        title: 'Zero split-brain sync failures',
        targetValue: 5,
        completionMode: 'completed_tasks',
      },
    });
    await dispatchOk(page, {
      requestId: 'ui-5',
      kind: 'write',
      op: 'plan_create_task',
      params: { title: 'Verify 30 MCP tools live', bucket: 'today', category: 'do', estimatedPomodoros: 2 },
    });

    await expect(page.locator('text=Automate Agent Workflows')).toBeVisible();
    await expect(page.locator('text=Zero split-brain sync failures')).toBeVisible();
    await page.waitForTimeout(250);
    await maybeCapture(page, 'tasks-and-okrs-live-sync.png');

    await page.locator('[title="Tasks"]').first().click();
    await expect(page.locator('text=Verify 30 MCP tools live')).toBeVisible();
  });

  test('TaskDetailModal preserves dirty edits with external notice, auto-closes on external delete, and PlanDayModal shows re-rank notice', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));

    await page.locator('[title="Plan"]').first().click();
    await page.locator('[title="Tasks"]').first().click();
    await expect(page.locator('text=Audit loopback transport')).toBeVisible();

    // Open TaskDetailModal for t-1 and dirty Notes
    await page.locator('text=Audit loopback transport').first().click();
    const modal = page.locator('.task-detail-panel');
    await expect(modal).toBeVisible();
    await modal.locator('.notes-edit-btn').click();
    const textarea = modal.locator('.notes-textarea');
    await expect(textarea).toBeVisible();
    await textarea.fill('My unsaved local edits in progress');

    // External MCP update on t-1 notes triggers inline notice without overwriting textarea
    await dispatchOk(page, {
      requestId: 'modal-1',
      kind: 'write',
      op: 'plan_update_task',
      params: { taskId: 't-1', notes: 'Updated notes written by MCP bridge.' },
    });

    expect(pageErrors, `Unexpected page errors: ${pageErrors.join('; ')}`).toEqual([]);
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
    await dispatchOk(page, {
      requestId: 'modal-2',
      kind: 'write',
      op: 'plan_delete_task',
      params: { taskId: 't-1', confirm: true },
    });
    await expect(modal).toHaveCount(0);

    // Open PlanDayModal on Day plan and create a task externally -> shows re-rank notice
    await page.locator('[title="Day plan"]').first().click();
    await page.locator('.focus-plan-day-btn').click();
    const planModal = page.locator('.planday-modal');
    await expect(planModal).toBeVisible();

    await dispatchOk(page, {
      requestId: 'modal-3',
      kind: 'write',
      op: 'plan_create_task',
      params: { title: 'Urgent External Priority', bucket: 'today', category: 'do', estimatedPomodoros: 1 },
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

    const oneChangeInput = page.getByRole('textbox', { name: 'One change for next week?' });
    await expect(oneChangeInput).toBeVisible();
    await oneChangeInput.fill('User typed reflection stays intact');

    // External MCP saves a score entry on kr-1 AND another prompt while user has edited One change
    await dispatchOk(page, {
      requestId: 'rev-1',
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

    await expect(oneChangeInput).toHaveValue('User typed reflection stays intact');
    await expect(page.locator('text=External AI takeaway')).toBeVisible();
    await maybeCapture(page, 'review-wizard-live-rebase.png');

    // External draft deletion cancels pending autosave, surfaces inline notice without wiping input,
    // and never resurrects deleted draft across debounce window or unmount.
    await dispatchOk(page, {
      requestId: 'rev-2',
      kind: 'write',
      op: 'analytics_delete_review_draft',
      params: { weekStart: '2026-01-05', confirm: true },
    });

    await expect(oneChangeInput).toHaveValue('User typed reflection stays intact');
    await expect(page.locator('.rw-external-delete-notice')).toContainText(
      'This draft was deleted externally.',
    );
    await maybeCapture(page, 'review-wizard-external-delete-notice.png');

    await page.waitForTimeout(1400);
    const revCountAfterDebounce = await page.evaluate(async () => {
      const doc = await window.__getAutomergeDoc!();
      return (doc.reviews ?? []).length;
    });
    expect(revCountAfterDebounce).toBe(0);

    // Unmount ReviewWizard (navigate to Focus analytics) -> unmount flush must NOT resurrect either
    await page.locator('[title="Focus analytics"]').first().click();
    await page.waitForTimeout(200);
    const revCountAfterUnmount = await page.evaluate(async () => {
      const doc = await window.__getAutomergeDoc!();
      return (doc.reviews ?? []).length;
    });
    expect(revCountAfterUnmount).toBe(0);
  });

  test('habit-linked Key Result can switch to another completion mode via UI and clears habitId', async ({ page }) => {
    await page.evaluate(async () => {
      await window.__updateAutomergeDoc!('Add habit-linked KR', (d: any) => {
        d.keyResults.push({
          id: 'kr-habit',
          objectiveId: 'o-1',
          title: 'Habit-linked KR',
          targetValue: 10,
          currentValue: 1,
          unit: 'ticks',
          confidence: 'on_track',
          completionMode: 'habit',
          habitId: 'h-1',
          order: 1,
          createdAt: '2026-01-02T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        });
      });
      window.dispatchEvent(new CustomEvent('myokr-data-synced'));
    });

    await page.locator('[title="Plan"]').first().click();
    await page.locator('[title="Objectives"]').first().click();
    const modeTrigger = page.getByRole('combobox', { name: 'KR mode for Habit-linked KR' });
    await expect(modeTrigger).toContainText('Habit Ticks');

    await modeTrigger.click();
    await page.getByRole('option', { name: 'Completed Tasks' }).click();
    await expect(modeTrigger).toContainText('Completed Tasks');

    // Wait for Automerge persistence and verify it does NOT revert after reload or reconcile
    await expect.poll(async () => {
      return await page.evaluate(async () => {
        const doc = await window.__getAutomergeDoc!();
        const kr = doc.keyResults.find((k: any) => String(k.id) === 'kr-habit');
        return kr ? { mode: String(kr.completionMode), unit: String(kr.unit), habitId: kr.habitId ?? null } : null;
      });
    }, { timeout: 3000 }).toEqual({ mode: 'completed_tasks', unit: 'tasks', habitId: null });

    await expect(modeTrigger).toContainText('Completed Tasks');
    await maybeCapture(page, 'kr-mode-switched-from-habit.png');

    // Option A bridge check: explicit non-null habitId with non-habit mode still rejects, omitting habitId clears it.
    const rejectAttach = await page.evaluate(async () => {
      return await window.__dispatchMockMcpBridgeRequest!({
        requestId: 'kr-mode-reject',
        deadlineEpochMs: Date.now() + 10_000,
        kind: 'write',
        op: 'plan_update_key_result',
        params: { keyResultId: 'kr-habit', completionMode: 'manual', habitId: 'h-1' },
      });
    });
    expect(rejectAttach.ok).toBe(false);
    expect(rejectAttach.status).toBe(400);

    await dispatchOk(page, {
      requestId: 'kr-mode-habit',
      kind: 'write',
      op: 'plan_update_key_result',
      params: { keyResultId: 'kr-habit', completionMode: 'habit', habitId: 'h-1' },
    });
    const bridgeSwitch = await dispatchOk(page, {
      requestId: 'kr-mode-clear',
      kind: 'write',
      op: 'plan_update_key_result',
      params: { keyResultId: 'kr-habit', completionMode: 'manual' },
    });
    expect(bridgeSwitch.keyResult.completionMode).toBe('manual');
    expect(bridgeSwitch.keyResult.habitId).toBeUndefined();
  });

  test('ReviewWizard persists recomputed derived KR values into existing draft without overwriting entry metadata', async ({ page }) => {
    await page.evaluate(async () => {
      await window.__updateAutomergeDoc!('Seed habit KR and existing review draft', (d: any) => {
        d.keyResults = [
          {
            id: 'kr-habit-derived',
            objectiveId: 'o-1',
            title: 'Weekly Habit Consistency',
            targetValue: 7,
            currentValue: 0,
            unit: 'ticks',
            confidence: 'at_risk',
            completionMode: 'habit',
            habitId: 'h-1',
            order: 0,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ];
        d.reviews = [
          {
            id: 'draft-2026-01-05',
            weekStartDate: '2026-01-05',
            weekEndDate: '2026-01-11',
            cycleId: 'c-jan',
            entries: [
              {
                keyResultId: 'kr-habit-derived',
                previousValue: 0,
                currentValue: 0,
                confidence: 'at_risk',
                note: 'Keep existing reflection note',
              },
            ],
            prompts: [
              { id: 'one_change-2026-01-05', type: 'one_change', text: 'One change for next week?', answer: '' },
            ],
            pomodoroStats: { totalPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, pomodorosByKeyResult: {} },
          },
        ];
      });
      window.dispatchEvent(new CustomEvent('myokr-data-synced'));
    });

    await page.locator('[title="Progress"]').first().click();
    await page.locator('[title="Weekly review"]').first().click();
    await expect(page.locator('.review-wizard')).toBeVisible();

    // Ticking habit inside 2026-01-05..2026-01-11 recomputes derived value to 1
    await dispatchOk(page, {
      requestId: 'rev-derived-tick',
      kind: 'write',
      op: 'focus_set_habit_tick',
      params: { habitId: 'h-1', date: '2026-01-08', ticked: true },
    });

    // Wait past 1s debounce and assert persisted draft receives recomputed currentValue AND keeps existing note/confidence
    await expect.poll(async () => {
      return await page.evaluate(async () => {
        const doc = await window.__getAutomergeDoc!();
        const entry = (doc.reviews ?? [])[0]?.entries?.find((e: any) => String(e.keyResultId) === 'kr-habit-derived');
        return entry
          ? { currentValue: entry.currentValue, confidence: String(entry.confidence), note: String(entry.note ?? '') }
          : null;
      });
    }, { timeout: 3500 }).toEqual({ currentValue: 1, confidence: 'at_risk', note: 'Keep existing reflection note' });
  });

  test('ReviewWizard autosave preserves prompt edits typed while an earlier save is in flight', async ({ page }) => {
    await page.locator('[title="Progress"]').first().click();
    await page.locator('[title="Weekly review"]').first().click();
    await expect(page.locator('.review-wizard')).toBeVisible();
    await page.getByRole('button', { name: /Score key results/i }).click();
    await page.getByRole('button', { name: /Reflect/i }).click();

    const oneChangeInput = page.getByRole('textbox', { name: 'One change for next week?' });
    await expect(oneChangeInput).toBeVisible();

    // Pause Automerge queue before first autosave runs so save #1 hangs in flight
    await page.evaluate(() => {
      window.__getQueueInfoForTesting!().setIsUpdating(true);
    });
    await oneChangeInput.fill('First edit queued for save');
    // Wait past 1000ms debounce so save #1 captures snapshot and blocks inside Automerge queue
    await page.waitForTimeout(1150);

    // While save #1 is still in flight, user edits the same prompt again
    await oneChangeInput.fill('Final keystrokes while save in flight');

    // Release the queue shortly after so save #1 settles before debounce #2 fires
    await page.waitForTimeout(100);
    await page.evaluate(() => {
      window.__getQueueInfoForTesting!().setIsUpdating(false);
    });

    await expect.poll(async () => {
      return await page.evaluate(async () => {
        const doc = await window.__getAutomergeDoc!();
        const rev = (doc.reviews ?? [])[0];
        const prompt = (rev?.prompts ?? []).find((p: any) => String(p.type) === 'one_change');
        return prompt ? String(prompt.answer) : null;
      });
    }, { timeout: 3500 }).toBe('Final keystrokes while save in flight');
  });

  test('ReviewWizard queued autosave or unmount flush behind external delete does not resurrect deleted draft', async ({ page }) => {
    const seedExistingDraft = async () => {
      await page.evaluate(async () => {
        await window.__updateAutomergeDoc!('Seed existing draft for delete race', (d: any) => {
          d.reviews = [
            {
              id: 'draft-2026-01-05',
              weekStartDate: '2026-01-05',
              weekEndDate: '2026-01-11',
              cycleId: 'c-jan',
              entries: [
                { keyResultId: 'kr-1', previousValue: 0, currentValue: 25, confidence: 'on_track' },
              ],
              prompts: [
                { id: 'one_change-2026-01-05', type: 'one_change', text: 'One change for next week?', answer: 'Initial draft text' },
              ],
              pomodoroStats: { totalPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, pomodorosByKeyResult: {} },
            },
          ];
        });
        window.dispatchEvent(new CustomEvent('myokr-data-synced'));
      });
    };

    // Case A: Queued debounced autosave behind external delete while React prop `draft` is still non-null
    await seedExistingDraft();
    await page.locator('[title="Progress"]').first().click();
    await page.locator('[title="Weekly review"]').first().click();
    await expect(page.locator('.review-wizard')).toBeVisible();
    await page.getByRole('button', { name: /Score key results/i }).click();
    await page.getByRole('button', { name: /Reflect/i }).click();

    const oneChangeInput = page.getByRole('textbox', { name: 'One change for next week?' });
    await expect(oneChangeInput).toBeVisible();

    await page.evaluate(() => {
      window.__getQueueInfoForTesting!().setIsUpdating(true);
      (window as any).__pendingDelete = window.__dispatchMockMcpBridgeRequest!({
        requestId: 'race-del-1',
        deadlineEpochMs: Date.now() + 10_000,
        kind: 'write',
        op: 'analytics_delete_review_draft',
        params: { weekStart: '2026-01-05', confirm: true },
      });
    });

    await oneChangeInput.fill('Typed during queued delete race');
    await page.waitForTimeout(1150); // autosave schedules behind pending delete in updateQueue

    const resA = await page.evaluate(async () => {
      window.__getQueueInfoForTesting!().setIsUpdating(false);
      await (window as any).__pendingDelete;
      await window.__flushAutomergeQueue!(3000);
      return (await window.__getAutomergeDoc!()).reviews.length;
    });
    expect(resA).toBe(0);
    await expect(page.locator('.rw-external-delete-notice')).toBeVisible();
    await maybeCapture(page, 'review-wizard-queued-delete-race.png');

    // Case B: Unmount flush queued behind external delete while React still holds persisted draft
    await seedExistingDraft();
    await page.locator('[title="Focus analytics"]').first().click();
    await page.locator('[title="Weekly review"]').first().click();
    await expect(page.locator('.review-wizard')).toBeVisible();
    await page.getByRole('button', { name: /Score key results/i }).click();
    await page.getByRole('button', { name: /Reflect/i }).click();
    await expect(oneChangeInput).toBeVisible();

    await page.evaluate(() => {
      window.__getQueueInfoForTesting!().setIsUpdating(true);
      (window as any).__pendingDelete2 = window.__dispatchMockMcpBridgeRequest!({
        requestId: 'race-del-2',
        deadlineEpochMs: Date.now() + 10_000,
        kind: 'write',
        op: 'analytics_delete_review_draft',
        params: { weekStart: '2026-01-05', confirm: true },
      });
    });

    await oneChangeInput.fill('Typed before unmount behind delete');
    await page.locator('[title="Focus analytics"]').first().click(); // unmount immediately!

    await page.waitForTimeout(100);
    const resB = await page.evaluate(async () => {
      window.__getQueueInfoForTesting!().setIsUpdating(false);
      await (window as any).__pendingDelete2;
      await window.__flushAutomergeQueue!(3000);
      return (await window.__getAutomergeDoc!()).reviews.length;
    });
    expect(resB).toBe(0);
  });
});
