import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as Automerge from '@automerge/automerge';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const testFilePath = fileURLToPath(import.meta.url);
function resolveBundlePath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'dist', 'index.mjs'),
    path.resolve(process.cwd(), 'mcp-server', 'dist', 'index.mjs'),
    path.resolve(path.dirname(testFilePath), '..', 'dist', 'index.mjs'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0];
}

const EXPECTED_READ_TOOLS = [
  'analytics_get_cycle_pace',
  'analytics_get_focus_summary',
  'analytics_get_week_review_context',
  'analytics_list_weekly_reviews',
  'focus_get_day_plan',
  'focus_list_habits',
  'plan_get_task',
  'plan_list_cycles',
  'plan_list_objectives',
  'plan_list_tasks',
];

const EXPECTED_DELETE_TOOLS = new Set([
  'analytics_delete_review_draft',
  'focus_delete_habit',
  'plan_delete_cycle',
  'plan_delete_key_result',
  'plan_delete_objective',
  'plan_delete_task',
]);

const EXPECTED_TOOLS = [
  'analytics_delete_review_draft',
  'analytics_get_cycle_pace',
  'analytics_get_focus_summary',
  'analytics_get_week_review_context',
  'analytics_link_unlinked_tasks',
  'analytics_list_weekly_reviews',
  'analytics_save_review_draft',
  'focus_create_habit',
  'focus_delete_habit',
  'focus_get_day_plan',
  'focus_list_habits',
  'focus_set_habit_tick',
  'focus_update_day_plan',
  'focus_update_habit',
  'plan_clone_cycle',
  'plan_create_cycle',
  'plan_create_key_result',
  'plan_create_objective',
  'plan_create_task',
  'plan_delete_cycle',
  'plan_delete_key_result',
  'plan_delete_objective',
  'plan_delete_task',
  'plan_get_task',
  'plan_list_cycles',
  'plan_list_objectives',
  'plan_list_tasks',
  'plan_update_key_result',
  'plan_update_objective',
  'plan_update_task',
];

function createMultiChunkAutomergeBytes(): Uint8Array {
  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, (d) => {
    d.cycles = [
      {
        id: 'c1',
        name: 'December 2026',
        month: 11,
        year: 2026,
        isActive: true,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    d.objectives = [
      {
        id: 'o1',
        cycleId: 'c1',
        title: 'Launch stdio bundle',
        order: 0,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    d.keyResults = [
      {
        id: 'kr1',
        objectiveId: 'o1',
        title: 'Complete E2E checks',
        targetValue: 10,
        currentValue: 4,
        unit: 'tests',
        confidence: 'on_track',
        completionMode: 'manual',
        order: 0,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
    ];
    d.tasks = [
      {
        id: 't1',
        title: 'Inspect bundled server output',
        description: 'Notes markdown body for E2E verification.',
        estimatedPomodoros: 2,
        completedPomodoros: 1,
        isCompleted: false,
        createdAt: '2026-12-10T08:00:00.000Z',
        category: 'do',
        bucket: 'today',
        keyResultId: 'kr1',
      },
    ];
  });
  const snap = Automerge.save(doc);

  // Append an incremental change chunk to verify multi-chunk framing in the bundled server
  doc = Automerge.change(doc, (d) => {
    const tasks = d.tasks as Array<Record<string, unknown>>;
    tasks.push({
      id: 't2',
      title: 'Second chunk task',
      estimatedPomodoros: 1,
      completedPomodoros: 0,
      isCompleted: false,
      createdAt: '2026-12-11T08:00:00.000Z',
      category: 'decide',
      bucket: 'this_week',
    });
  });
  const inc = Automerge.saveIncremental(doc);
  Automerge.free(doc);

  const combined = new Uint8Array(snap.length + inc.length);
  combined.set(snap, 0);
  combined.set(inc, snap.length);
  return combined;
}

async function connectStdioBundle(dataPath: string) {
  const bundlePath = resolveBundlePath();
  await fs.access(bundlePath);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundlePath],
    env: {
      ...process.env,
      MYOKR_DATA_PATH: dataPath,
    },
    stderr: 'pipe',
  });

  const client = new Client({ name: 'e2e-stdio-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}

test('E2E stdio bundle serves all 10 read-only tools and 3 prompts over multi-chunk Automerge fixture', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-e2e-stdio-'));
  const dataPath = path.join(dir, 'myokr-data.automerge');
  await fs.writeFile(dataPath, createMultiChunkAutomergeBytes());

  const { client, transport } = await connectStdioBundle(dataPath);
  try {
    const listedTools = await client.listTools();
    assert.deepEqual(
      listedTools.tools.map((t) => t.name).sort(),
      EXPECTED_TOOLS,
    );

    for (const tool of listedTools.tools) {
      const isRead = EXPECTED_READ_TOOLS.includes(tool.name);
      const isDelete = EXPECTED_DELETE_TOOLS.has(tool.name);
      assert.equal(tool.annotations?.readOnlyHint, isRead, `${tool.name} unexpected readOnlyHint`);
      assert.equal(tool.annotations?.destructiveHint, isDelete, `${tool.name} unexpected destructiveHint`);
      assert.equal(tool.annotations?.openWorldHint, false, `${tool.name} openWorldHint must be false`);
      assert.ok(
        tool.inputSchema?.properties && Object.keys(tool.inputSchema.properties).length > 0,
        `${tool.name} must expose non-empty inputSchema properties`,
      );
    }

    const listedPrompts = await client.listPrompts();
    assert.deepEqual(
      listedPrompts.prompts.map((p) => p.name).sort(),
      ['diagnose-behind-pace', 'plan-my-day', 'weekly-review-coach'],
    );
    for (const [pName, pArgs] of [
      ['plan-my-day', {}],
      ['weekly-review-coach', { weekStart: '2026-12-14' }],
      ['diagnose-behind-pace', { cycleId: 'c1' }],
    ] as const) {
      const promptRes = await client.getPrompt({ name: pName, arguments: { ...pArgs } });
      assert.equal(promptRes.messages.length, 1);
    }

    // Exercise ALL 10 tools over the real compiled stdio binary & assert clean JSON + no structuredContent
    const stdioCalls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'focus_get_day_plan', args: { today: '2026-12-15' } },
      { name: 'focus_list_habits', args: { today: '2026-12-15' } },
      { name: 'plan_list_tasks', args: { today: '2026-12-15' } },
      { name: 'plan_get_task', args: { taskId: 't1' } },
      { name: 'plan_list_cycles', args: { today: '2026-12-15' } },
      { name: 'plan_list_objectives', args: { today: '2026-12-15' } },
      { name: 'analytics_get_focus_summary', args: { today: '2026-12-15' } },
      { name: 'analytics_get_cycle_pace', args: { today: '2026-12-15' } },
      { name: 'analytics_list_weekly_reviews', args: { today: '2026-12-15', includeCyclesWithoutFinishedWeeks: true } },
      { name: 'analytics_get_week_review_context', args: { weekStart: '2026-12-14', today: '2026-12-15' } },
    ];
    const results = new Map<string, Record<string, any>>();
    for (const c of stdioCalls) {
      const res = await client.callTool({ name: c.name, arguments: c.args });
      assert.notEqual(res.isError, true, `${c.name} returned error: ${JSON.stringify(res.content)}`);
      assert.equal(res.structuredContent, undefined, `${c.name} must omit structuredContent`);
      const text = (res.content as Array<{ type: string; text: string }>)[0].text;
      results.set(c.name, JSON.parse(text) as Record<string, any>);
    }

    const parsedTasks = results.get('plan_list_tasks')!;
    assert.equal(parsedTasks.exists, true);
    assert.equal(parsedTasks.total, 2);
    assert.deepEqual(parsedTasks.items.map((i: { id: string }) => i.id), ['t1', 't2']);

    const parsedObj = results.get('plan_list_objectives')!;
    assert.equal(parsedObj.objectives[0]?.id, 'o1');
    assert.equal(parsedObj.objectives[0]?.keyResults[0]?.effectiveValue, 4);
  } finally {
    await Promise.allSettled([client.close(), transport.close()]);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('E2E stdio CLI supports --version, --help, and symlinked entrypoint invocation', async () => {
  const bundlePath = resolveBundlePath();
  const ver = spawnSync(process.execPath, [bundlePath, '--version'], { encoding: 'utf8' });
  assert.equal(ver.status, 0);
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/);

  const help = spawnSync(process.execPath, [bundlePath, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /myokr-mcp/);

  if (process.platform !== 'win32') {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-e2e-symlink-'));
    try {
      const linkPath = path.join(dir, 'myokr-mcp-link.mjs');
      await fs.symlink(bundlePath, linkPath);
      const viaLink = spawnSync(process.execPath, [linkPath, '--version'], { encoding: 'utf8' });
      assert.equal(viaLink.status, 0);
      assert.equal(viaLink.stdout.trim(), ver.stdout.trim());
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

test('E2E stdio bundle handles fresh install (ENOENT) gracefully without crashing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-e2e-empty-'));
  const missingPath = path.join(dir, 'does-not-exist.automerge');

  const { client, transport } = await connectStdioBundle(missingPath);
  try {
    const res = await client.callTool({
      name: 'focus_get_day_plan',
      arguments: { today: '2026-12-15' },
    });
    assert.notEqual(res.isError, true);
    const resContent = res.content as Array<{ type: string; text: string }>;
    const payload = JSON.parse(resContent[0].text) as {
      exists: boolean;
      nowTask: unknown;
      totalOpenTasks: number;
      message?: string;
    };
    assert.equal(payload.exists, false);
    assert.equal(payload.nowTask, null);
    assert.equal(payload.totalOpenTasks, 0);
    assert.match(payload.message ?? '', /No myokr-data\.automerge found/);
  } finally {
    await Promise.allSettled([client.close(), transport.close()]);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('E2E stdio bundle returns scrubbed isError on corrupt file with .bak without crashing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-e2e-corrupt-'));
  const corruptPath = path.join(dir, 'corrupt.automerge');
  await fs.writeFile(corruptPath, Uint8Array.from([0xde, 0xad, 0xbe, 0xef]));
  await fs.writeFile(`${corruptPath}.bak`, createMultiChunkAutomergeBytes());

  const { client, transport } = await connectStdioBundle(corruptPath);
  try {
    const res = await client.callTool({
      name: 'plan_list_tasks',
      arguments: { today: '2026-12-15' },
    });
    assert.equal(res.isError, true);
    assert.equal(res.structuredContent, undefined);
    const errText = (res.content as Array<{ text: string }>)[0].text;
    assert.match(errText, /\.bak\) exists/);
    assert.equal(errText.includes(dir), false);
  } finally {
    await Promise.allSettled([client.close(), transport.close()]);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('stdio-guard redirects all console output and stray stdout.write to stderr while preserving mcpStdout', () => {
  const guardPath = path.resolve(process.cwd(), 'src', 'stdio-guard.ts');
  const script = [
    `import { mcpStdout } from ${JSON.stringify(guardPath)};`,
    `console.log('LOG_LEAK');`,
    `console.info('INFO_LEAK');`,
    `console.debug('DEBUG_LEAK');`,
    `console.dir({ dirLeak: true });`,
    `console.dirxml({ dirxmlLeak: true });`,
    `console.table([{ tableLeak: 1 }]);`,
    `process.stdout.write('RAW_STDOUT_LEAK\\n');`,
    `mcpStdout.write('{"jsonrpc":"2.0","id":1}\\n');`,
  ].join('\n');

  const esbuildBin = path.resolve(process.cwd(), '..', 'node_modules', '.bin', 'esbuild');
  const compiled = spawnSync(
    existsSync(esbuildBin) ? esbuildBin : 'npx',
    [...(existsSync(esbuildBin) ? [] : ['esbuild']), '--bundle', '--platform=node', '--format=esm', '--loader=ts'],
    { input: script, encoding: 'utf8' },
  );
  assert.equal(compiled.status, 0, compiled.stderr);

  const run = spawnSync(process.execPath, ['--input-type=module', '-e', compiled.stdout], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '{"jsonrpc":"2.0","id":1}\n');
  assert.match(run.stderr, /LOG_LEAK/);
  assert.match(run.stderr, /dirxmlLeak/);
  assert.match(run.stderr, /RAW_STDOUT_LEAK/);
});
