import { test, expect, type Page } from '@playwright/test';
import wireSamples from './fixtures/mcp-http-wire.json' with { type: 'json' };
import tools from './fixtures/mcp-tools.json' with { type: 'json' };
import { MCP_PROMPT_CATALOG, MCP_TOOL_CATALOG } from '../src/lib/mcp-tool-catalog';

// Thursday. Its week ends on Sunday 1 February, so February is already the Day plan's cycle.
const NOW = Date.UTC(2026, 0, 29, 9, 0, 0);

/** Every text a person typed into the seeded doc carries this. */
const STORED = 'STORED';

async function bootApp(page: Page) {
  await page.addInitScript((ms) => {
    const RealDate = Date;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Date = class extends RealDate {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      constructor(...args: any[]) { super(...(args.length ? args : [ms])); }
      static now() { return ms; }
    } as unknown as DateConstructor;
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
  }, NOW);
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });
}

async function seedStoredTexts(page: Page) {
  await page.evaluate(async (stored) => {
    const at = '2026-01-01T00:00:00.000Z';
    const cycle = (id: string, month: number) =>
      ({ id, name: `${stored} cycle ${id}`, month, year: 2026, isActive: false, createdAt: at });
    const objective = (id: string, cycleId: string) =>
      ({ id, cycleId, title: `${stored} objective`, description: `${stored} why`, reward: `${stored} reward`, order: 0, createdAt: at });
    const keyResult = (id: string, completionMode: string) => ({
      id, objectiveId: 'o-jan', title: `${stored} key result`, targetValue: 10, currentValue: 2, unit: `${stored} unit`,
      confidence: 'on_track', completionMode, order: 0, createdAt: at, updatedAt: at,
    });
    const task = (id: string) => ({
      id, title: `${stored} task`, description: `${stored} notes`, estimatedPomodoros: 2, completedPomodoros: 0,
      isCompleted: false, bucket: 'today', category: 'do', createdAt: at, updatedAt: at,
      todos: [{ id: `${id}-todo`, text: `${stored} todo`, completed: false, createdAt: at }],
      comments: [{ id: `${id}-comment`, text: `${stored} comment`, createdAt: at }],
    });
    const habit = (id: string) =>
      ({ id, name: `${stored} habit`, status: 'in_progress', ticks: ['2026-01-20'], createdAt: at, updatedAt: at });
    const review = (id: string, cycleId: string, weekStartDate: string, weekEndDate: string) => ({
      id, cycleId, weekStartDate, weekEndDate, entries: [],
      prompts: [{ id: `${id}-p`, type: 'one_change', text: `${stored} prompt`, answer: `${stored} answer` }],
      pomodoroStats: { totalPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, pomodorosByKeyResult: {} },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await window.__updateAutomergeDoc!('Seed', (d: any) => {
      d.cycles = [cycle('c-jan', 0), cycle('c-feb', 1), cycle('c-mar', 2), cycle('c-apr', 3), cycle('c-jun', 5)];
      d.objectives = [objective('o-jan', 'c-jan'), objective('o-empty', 'c-jan'), objective('o-mar', 'c-mar')];
      d.keyResults = [keyResult('k-manual', 'manual'), keyResult('k-derived', 'focus_pomodoros'), keyResult('k-old', 'manual')];
      d.tasks = [
        task('t-1'), task('t-old'),
        { ...task('t-focused'), completedPomodoros: 1 },
        { ...task('t-linked'), keyResultId: 'k-derived' },
      ];
      d.habits = [habit('h-1'), habit('h-old')];
      d.reviews = [review('r-apr', 'c-apr', '2026-04-06', '2026-04-12'), review('r-draft', 'c-jan', '2026-01-12', '2026-01-18')];
    });
  }, STORED);
}

interface Permissions { readEnabled?: boolean; deleteEnabled: boolean }

/** Sends one `tools/call` through the channel the engine registered with Rust. */
async function send(page: Page, params: string, permissions: Permissions) {
  const body = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":${params}}`;
  const reply = await page.evaluate((sent) => window.__dispatchMockMcpHttpRequest!(sent), { body, ...permissions });
  const { result } = JSON.parse(reply.body) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { raw: reply.body, isError: result.isError === true, text: result.content[0].text };
}

const callTool = (page: Page, name: string, args: Record<string, unknown>, permissions: Permissions) =>
  send(page, JSON.stringify({ name, arguments: args }), permissions);

const WRITE_ONLY = { readEnabled: false, deleteEnabled: true };
const READ_ONLY = { readEnabled: true, deleteEnabled: false };

test.describe('In-app MCP engine', () => {
  test.beforeEach(async ({ page }) => {
    await bootApp(page);
    await seedStoredTexts(page);
  });

  test('a task stored with no id is read under the id it can be written with', async ({ page }) => {
    const id = await page.evaluate(async () => {
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      const store = await import('/src/lib/automerge-storage.ts');
      await store.updateAutomergeDoc('An old task', (d: any) => { d.tasks.push({ title: 'No id yet' }); });
      return (await pomo.loadTasks()).at(-1)!.id;
    });
    const got = await callTool(page, 'plan_get_task', { taskId: id }, READ_ONLY);
    expect(got.isError, got.text).toBe(false);
    expect(got.text).toContain('No id yet');
  });

  test('with reads off, every write answers with a receipt and nothing myOKR stores', async ({ page }) => {
    // [tool, arguments, the id the receipt names]
    const writes: Array<[string, Record<string, unknown>, string?]> = [
      ['focus_update_day_plan', { action: 'pin_first', taskIds: ['t-1'] }],
      ['focus_create_habit', { id: 'h-new', name: 'Stretch' }, 'h-new'],
      ['focus_update_habit', { habitId: 'h-1', status: 'formed' }, 'h-1'],
      ['focus_set_habit_tick', { habitId: 'h-1', date: '2026-01-28', ticked: true }, 'h-1'],
      ['focus_delete_habit', { habitId: 'h-old', confirm: true }],
      ['plan_create_task', { id: 't-new', title: 'Call the bank', keyResultId: 'k-manual' }, 't-new'],
      ['plan_update_task', { taskId: 't-1', estimatedPomodoros: 3 }, 't-1'],
      ['plan_delete_task', { taskId: 't-old', confirm: true }],
      ['plan_create_cycle', { month: 0, year: 2026 }, 'c-jan'],
      ['plan_clone_cycle', { sourceCycleId: 'c-jan', targetMonth: 5, targetYear: 2026 }, 'c-jun'],
      ['plan_delete_cycle', { cycleId: 'c-jul', confirm: true }],
      ['plan_create_objective', { id: 'o-new', cycleId: 'c-jan', title: 'Ship it' }, 'o-new'],
      ['plan_update_objective', { objectiveId: 'o-jan', reward: null }, 'o-jan'],
      ['plan_delete_objective', { objectiveId: 'o-empty', confirm: true }],
      ['plan_create_key_result', { id: 'k-new', objectiveId: 'o-jan', title: 'Ten calls', targetValue: 10 }, 'k-new'],
      ['plan_update_key_result', { keyResultId: 'k-manual', currentValue: 5 }, 'k-manual'],
      ['plan_delete_key_result', { keyResultId: 'k-old', confirm: true }],
      ['analytics_save_review_draft', { weekStart: '2026-01-12', entries: [{ keyResultId: 'k-manual', confidence: 'at_risk' }] }, 'r-draft'],
      ['analytics_delete_review_draft', { weekStart: '2026-01-12', confirm: true }],
      ['analytics_link_unlinked_tasks', { cycleId: 'c-jan', assignments: { 't-1': 'k-manual' } }],
    ];
    await callTool(page, 'plan_create_cycle', { id: 'c-jul', month: 6, year: 2026 }, WRITE_ONLY);

    for (const [name, args, id] of writes) {
      const reply = await callTool(page, name, args, WRITE_ONLY);
      expect.soft(reply.isError, `${name}: ${reply.text}`).toBe(false);
      expect.soft(reply.raw, name).not.toContain(STORED);
      expect.soft(reply.text, name).toBe(JSON.stringify(id ? { ok: true, id } : { ok: true }));
    }

    const listed = await page.evaluate(() => window.__dispatchMockMcpHttpRequest!({
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      readEnabled: false,
      deleteEnabled: false,
    }));
    const { result } = JSON.parse(listed.body) as {
      result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }> };
    };
    const names = (readOnlyHint: boolean, destructiveHint: boolean) => result.tools
      .filter((t) => t.annotations.readOnlyHint === readOnlyHint && t.annotations.destructiveHint === destructiveHint)
      .map((t) => t.name).sort();
    // Rust's own test tries exactly these against its switches.
    expect([...tools.read].sort()).toEqual(names(true, false));
    expect([...tools.write].sort()).toEqual(names(false, false));
    expect([...tools.delete].sort()).toEqual(names(false, true));
    expect(writes.map(([name]) => name).sort()).toEqual([...tools.write, ...tools.delete].sort());

    // Pure UI catalog must match the live in-app engine's tools/list and prompts/list.
    const catalogNames = (access: 'read' | 'write' | 'delete') =>
      MCP_TOOL_CATALOG.filter((t) => t.access === access).map((t) => t.name).sort();
    expect(catalogNames('read')).toEqual(names(true, false));
    expect(catalogNames('write')).toEqual(names(false, false));
    expect(catalogNames('delete')).toEqual(names(false, true));

    const listedPrompts = await page.evaluate(() => window.__dispatchMockMcpHttpRequest!({
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'prompts/list' }),
      readEnabled: false,
      deleteEnabled: false,
    }));
    const promptsJson = JSON.parse(listedPrompts.body) as {
      result: { prompts: Array<{ name: string; title: string }> };
    };
    const livePromptMap = Object.fromEntries(
      promptsJson.result.prompts.map((p) => [p.name, p.title]).sort(([a], [b]) => a.localeCompare(b)),
    );
    const catalogPromptMap = Object.fromEntries(
      MCP_PROMPT_CATALOG.map((p) => [p.name, p.title]).sort(([a], [b]) => a.localeCompare(b)),
    );
    expect(catalogPromptMap).toEqual(livePromptMap);
  });

  // A receipt says only "ok", so nobody would notice that nothing was created.
  test('an id that is already used is refused', async ({ page }) => {
    const writes: Array<[string, Record<string, unknown>, string]> = [
      ['focus_create_habit', { id: 'h-1', name: 'Stretch' }, 'h-1'],
      ['plan_create_task', { id: 't-1', title: 'Call the bank' }, 't-1'],
      ['plan_create_task', { title: 'Call the bank', todos: [{ id: 'twice', text: 'Find it' }, { id: 'twice', text: 'Call' }] }, 'twice'],
      ['plan_create_objective', { id: 'o-jan', cycleId: 'c-mar', title: 'Ship it' }, 'o-jan'],
      ['plan_create_key_result', { id: 'k-old', objectiveId: 'o-mar', title: 'Ten calls', targetValue: 10 }, 'k-old'],
      ['plan_update_task', { taskId: 't-1', todoOps: { add: [{ id: 't-1-todo', text: 'Find the number' }] } }, 't-1-todo'],
      ['plan_update_task', { taskId: 't-1', commentOps: { add: [{ id: 't-1-comment', text: 'Closed today' }] } }, 't-1-comment'],
    ];
    for (const [name, args, id] of writes) {
      const reply = await callTool(page, name, args, WRITE_ONLY);
      expect.soft(reply.isError, `${name}: ${reply.text}`).toBe(true);
      expect.soft(reply.text, name).toContain(`ID already exists: ${id}`);
    }
  });

  test('a write sent again with the same key runs once', async ({ page }) => {
    const create = { id: 't-bank', title: 'Call the bank', idempotencyKey: 'call-the-bank' };
    for (const attempt of ['first', 'again']) {
      const reply = await callTool(page, 'plan_create_task', create, WRITE_ONLY);
      expect(reply.text, attempt).toBe('{"ok":true,"id":"t-bank"}');
    }
  });

  // Its client was told by then that it timed out.
  test('a write that waited past its deadline does not run, wherever it waited', async ({ page }) => {
    const params = { name: 'plan_create_task', arguments: { id: 't-late', title: 'Call the bank' } };
    const request = { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }), ...WRITE_ONLY };

    const beforeTheEngine = await page.evaluate((sent) =>
      window.__dispatchMockMcpHttpRequest!({ ...sent, deadlineEpochMs: Date.now() - 1 }), request);
    expect(beforeTheEngine.status).toBe(504);

    const behindAnotherSave = await page.evaluate(async (sent) => {
      const saves = window.__getQueueInfoForTesting!();
      saves.setIsUpdating(true);
      const deadlineEpochMs = Date.now() + 1_000;
      const reply = window.__dispatchMockMcpHttpRequest!({ ...sent, deadlineEpochMs });
      while (saves.getQueueLength() === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      Date.now = () => deadlineEpochMs + 1;
      saves.setIsUpdating(false);
      return (await reply).body;
    }, request);
    expect(behindAnotherSave).toContain('deadline expired');

    expect(await callTool(page, 'plan_get_task', { taskId: 't-late' }, READ_ONLY)).toMatchObject({ isError: true });
  });

  test('with reads off, no read gets through, even one that Rust cannot recognise', async ({ page }) => {
    const needed: Record<string, Record<string, unknown>> = {
      plan_get_task: { taskId: 't-1' },
      analytics_get_week_review_context: { weekStart: '2026-01-12' },
    };
    for (const name of tools.read) {
      const call = JSON.stringify({ name, arguments: needed[name] ?? {} });
      // The MCP SDK finds the name of this call on the prototype. Rust finds none.
      for (const params of [call, `{"__proto__":${call}}`]) {
        expect.soft(await send(page, params, READ_ONLY), params).toMatchObject({ isError: false });

        const refused = await send(page, params, WRITE_ONLY);
        expect.soft(refused.text, params).toContain('Turn on Allow AI reads');
        expect.soft(refused.isError, params).toBe(true);
        expect.soft(refused.raw, params).not.toContain(STORED);
      }
    }
  });

  test('with reads on, a write shows its result and the Day plan is the one on screen', async ({ page }) => {
    const updated = await callTool(page, 'plan_update_task', { taskId: 't-1', estimatedPomodoros: 3 }, READ_ONLY);
    expect(updated.text).toContain(`${STORED} task`);

    const dayPlan = await callTool(page, 'focus_get_day_plan', {}, READ_ONLY);
    expect(JSON.parse(dayPlan.text)).toMatchObject({ source: 'live_bridge', today: '2026-01-29' });
  });

  test('a request that does not say whether reads are on counts as reads off', async ({ page }) => {
    const silent = { deleteEnabled: false };
    const updated = await callTool(page, 'plan_update_task', { taskId: 't-1', estimatedPomodoros: 3 }, silent);
    expect(updated.text).toBe('{"ok":true,"id":"t-1"}');
    expect((await callTool(page, 'plan_get_task', { taskId: 't-1' }, silent)).isError).toBe(true);
  });

  test('a refused write explains itself without showing what myOKR stores', async ({ page }) => {
    const refusals: Array<[string, Record<string, unknown>, string]> = [
      ['plan_delete_cycle', { cycleId: 'c-jan', confirm: true }, 'current or past cycle "c-jan"'],
      ['plan_delete_cycle', { cycleId: 'c-feb', confirm: true }, 'cycle "c-feb" because it is the active Day plan cycle'],
      ['plan_delete_cycle', { cycleId: 'c-mar', confirm: true }, 'cycle "c-mar" because it contains objectives'],
      ['plan_delete_cycle', { cycleId: 'c-apr', confirm: true }, 'cycle "c-apr" because weekly reviews reference it'],
      ['plan_clone_cycle', { sourceCycleId: 'c-jan', targetMonth: 2, targetYear: 2026 }, 'already has goals in cycle "c-mar"'],
      ['plan_delete_objective', { objectiveId: 'o-jan', confirm: true }, 'Objective "o-jan" still has key results'],
      ['plan_delete_task', { taskId: 't-focused', confirm: true }, 'task "t-focused" because it has logged Pomodoro focus history'],
      ['plan_update_task', { taskId: 't-1', title: 'Call', expectedUpdatedAt: '2025-12-31' }, 'Task "t-1" was modified concurrently'],
      ['plan_update_key_result', { keyResultId: 'k-derived', currentValue: 4 }, 'derived key result "k-derived"'],
      [
        'analytics_save_review_draft',
        { weekStart: '2026-01-12', entries: [{ keyResultId: 'k-derived', currentValue: 4 }] },
        'derived key result "k-derived"',
      ],
      [
        'analytics_link_unlinked_tasks',
        { cycleId: 'c-jan', assignments: { 't-linked': 'k-manual' } },
        'Task "t-linked" is already linked to a key result in cycle "c-jan"',
      ],
    ];
    const refuseAll = async () => {
      const texts: string[] = [];
      for (const [name, args, reason] of refusals) {
        const reply = await callTool(page, name, args, WRITE_ONLY);
        expect.soft(reply.isError, reply.text).toBe(true);
        expect.soft(reply.text).toContain(reason);
        expect.soft(reply.raw).not.toContain(STORED);
        texts.push(reply.text);
      }
      return texts;
    };
    const before = await refuseAll();

    // Dates, counts, modes and links are stored too. None of them may show.
    await page.evaluate(() => window.__updateAutomergeDoc!('Change', (d: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const find = (list: any[], id: string) => list.find((item) => item.id === id);
      find(d.tasks, 't-1').updatedAt = '2026-01-20T08:00:00.000Z';
      find(d.tasks, 't-focused').completedPomodoros = 4;
      find(d.tasks, 't-linked').keyResultId = 'k-old';
      find(d.keyResults, 'k-derived').completionMode = 'completed_tasks';
      d.keyResults.push({ ...JSON.parse(JSON.stringify(find(d.keyResults, 'k-old'))), id: 'k-more' });
    }));

    expect(await refuseAll()).toEqual(before);
  });

  // Rust's own test sends these samples from its side, so the two halves cannot drift apart.
  test('answers what Rust sends the way the shared samples say', async ({ page }) => {
    for (const { name, envelope, reply } of wireSamples) {
      const got = await page.evaluate((sent) => window.__dispatchMockMcpHttpRequest!(sent), envelope);
      expect.soft({ ...got, requestId: undefined, body: got.body && JSON.parse(got.body) }, name)
        .toEqual({ ...reply, body: reply.body && JSON.parse(reply.body) });
    }
  });
});
