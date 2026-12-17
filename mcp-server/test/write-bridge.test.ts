import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as Automerge from '@automerge/automerge';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveBridgeDiscoveryCandidates } from '../src/bridge-client';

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

function makeSeedAutomergeBytes(extraTasks: Array<Record<string, unknown>> = []): Uint8Array {
  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, (d) => {
    d.cycles = [
      {
        id: 'cycle-dec-2026',
        name: 'December 2026',
        month: 11,
        year: 2026,
        isActive: true,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    d.objectives = [
      {
        id: 'obj-1',
        cycleId: 'cycle-dec-2026',
        title: 'Ship RFC 0006',
        order: 0,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    d.keyResults = [
      {
        id: 'kr-1',
        objectiveId: 'obj-1',
        title: 'Complete bridge tests',
        targetValue: 10,
        currentValue: 2,
        unit: '%',
        confidence: 'on_track',
        completionMode: 'manual',
        order: 0,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    d.habits = [];
    d.tasks = extraTasks;
    d.history = [];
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
  return Automerge.save(doc);
}

interface MockBridgeController {
  bridgePath: string;
  port: number;
  instanceId: string;
  getToken: () => string;
  rotateToken: () => Promise<string>;
  setDeleteEnabled: (enabled: boolean) => Promise<void>;
  recordedRequests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }>;
  close: () => Promise<void>;
}

async function startMockAuthenticatedBridge(
  dir: string,
  opts: {
    squatterWrongHmac?: boolean;
    deleteEnabled?: boolean;
    rotateOnceOnWrite?: boolean;
    onWrite?: (op: string, params: Record<string, unknown>, idempotencyKey?: string) => Promise<{ status?: number; body: unknown }>;
    onReadFocus?: () => Promise<unknown>;
  } = {},
): Promise<MockBridgeController> {
  const bridgePath = path.join(dir, 'mcp-bridge.json');
  const instanceId = crypto.randomBytes(16).toString('hex');
  let token = crypto.randomBytes(32).toString('hex');
  let deleteEnabled = Boolean(opts.deleteEnabled);
  let rotateOnNextWrite = Boolean(opts.rotateOnceOnWrite);
  const recordedRequests: MockBridgeController['recordedRequests'] = [];

  const writeDiscovery = async () => {
    await fs.writeFile(
      bridgePath,
      JSON.stringify({
        version: 1,
        port,
        pid: process.pid,
        instanceId,
        token,
        deleteEnabled,
      }),
      { mode: 0o600 },
    );
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      recordedRequests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: bodyStr,
      });

      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && u.pathname === '/v1/hello') {
        const nonce = u.searchParams.get('nonce') ?? '';
        const keyBuf = Buffer.from(token, 'hex');
        const mac = opts.squatterWrongHmac
          ? '00'.repeat(32)
          : crypto.createHmac('sha256', keyBuf).update(`myokr-hello:${instanceId}:${nonce}`, 'utf8').digest('hex');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: 1, instanceId, pid: process.pid, deleteEnabled, hmac: mac }));
        return;
      }

      const auth = req.headers.authorization;
      if (rotateOnNextWrite && req.method === 'POST' && u.pathname === '/v1/write') {
        rotateOnNextWrite = false;
        token = crypto.randomBytes(32).toString('hex');
        await writeDiscovery();
      }
      if (auth !== `Bearer ${token}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid or missing bearer token.', code: 'UNAUTHORIZED' }));
        return;
      }

      if (req.method === 'GET' && u.pathname === '/v1/state/focus') {
        const data = opts.onReadFocus
          ? await opts.onReadFocus()
          : { exists: true, source: 'live_bridge', today: '2026-12-15', nowTask: null, upNext: [] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data }));
        return;
      }

      if (req.method === 'POST' && u.pathname === '/v1/write') {
        if (req.headers['transfer-encoding']) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Transfer-Encoding rejected', code: 'BAD_FRAMING' }));
          return;
        }
        const parsed = JSON.parse(bodyStr) as { op: string; params: Record<string, unknown>; idempotencyKey?: string };
        if (parsed.op.includes('_delete_') && !deleteEnabled) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'AI delete operations are disabled in Settings.', code: 'DELETE_DISABLED' }));
          return;
        }
        const out = opts.onWrite
          ? await opts.onWrite(parsed.op, parsed.params ?? {}, parsed.idempotencyKey)
          : { status: 200, body: { op: parsed.op, params: parsed.params } };
        const status = out.status ?? 200;
        const wireBody = status >= 200 && status < 300 ? { ok: true, data: out.body } : out.body;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(wireBody));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found', code: 'NOT_FOUND' }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const port = addr.port;
  await writeDiscovery();

  return {
    bridgePath,
    port,
    instanceId,
    getToken: () => token,
    rotateToken: async () => {
      token = crypto.randomBytes(32).toString('hex');
      await writeDiscovery();
      return token;
    },
    setDeleteEnabled: async (enabled: boolean) => {
      deleteEnabled = enabled;
      await writeDiscovery();
    },
    recordedRequests,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function connectStdio(dataPath: string, bridgePath: string) {
  const bundlePath = resolveBundlePath();
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundlePath],
    env: {
      ...cleanEnv,
      MYOKR_DATA_PATH: dataPath,
      MYOKR_BRIDGE_PATH: bridgePath,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'write-bridge-test-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}

function readToolText(res: unknown): string {
  const items = (res as { content?: unknown } | null)?.content as Array<{ type?: string; text?: string }>;
  assert.ok(Array.isArray(items) && typeof items[0]?.text === 'string');
  return items[0].text;
}

test('Write bridge rejects port-squatter on /v1/hello without ever leaking Bearer token', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-wb-squat-'));
  const dataPath = path.join(dir, 'myokr-data.automerge');
  await fs.writeFile(dataPath, makeSeedAutomergeBytes());

  const squatter = await startMockAuthenticatedBridge(dir, { squatterWrongHmac: true });
  const { client, transport } = await connectStdio(dataPath, squatter.bridgePath);
  try {
    const res = await client.callTool({
      name: 'plan_create_task',
      arguments: { title: 'Should not reach squatter' },
    });
    assert.equal(res.isError, true);
    const errText = readToolText(res);
    assert.match(errText, /HMAC|identity verification/i);
    // Token hex must never appear in error messages either
    assert.equal(errText.includes(squatter.getToken()), false);

    // Crucial security assertion: squatter saw ONLY GET /v1/hello with zero Authorization header
    assert.equal(squatter.recordedRequests.length, 1);
    assert.equal(squatter.recordedRequests[0].method, 'GET');
    assert.match(squatter.recordedRequests[0].url, /^\/v1\/hello\?nonce=[0-9a-f]{32}$/);
    assert.equal(squatter.recordedRequests[0].headers.authorization, undefined);
  } finally {
    await transport.close();
    await squatter.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Write bridge handles 401 token rotation, live focus parity, read-after-write cache clear, and delete gating', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-wb-live-'));
  const dataPath = path.join(dir, 'myokr-data.automerge');
  await fs.writeFile(dataPath, makeSeedAutomergeBytes());

  const bridge = await startMockAuthenticatedBridge(dir, {
    deleteEnabled: false,
    rotateOnceOnWrite: true,
    onReadFocus: async () => ({
      exists: true,
      source: 'live_bridge',
      today: '2026-12-15',
      activeTimer: {
        sessionType: 'focus',
        isRunning: true,
        timeLeftSeconds: 1200,
        activeTaskId: 't-disk-after-write',
        activeTaskTitle: 'Synced Task',
        completedPomos: 1,
      },
      nowTask: { id: 't-disk-after-write', title: 'Synced Task' },
      upNext: [],
    }),
    onWrite: async (op, params, idempotencyKey) => {
      assert.ok(idempotencyKey && idempotencyKey.length >= 8);
      if (op === 'plan_create_task') {
        const nextBytes = makeSeedAutomergeBytes([
          {
            id: 't-disk-after-write',
            title: String(params.title ?? 'Created via Bridge'),
            estimatedPomodoros: 2,
            completedPomodoros: 0,
            isCompleted: false,
            bucket: 'today',
            createdAt: '2026-12-15T10:00:00.000Z',
            updatedAt: '2026-12-15T10:00:00.000Z',
          },
        ]);
        await fs.writeFile(dataPath, nextBytes);
        return {
          body: { task: { id: 't-disk-after-write', title: params.title, bucket: 'today' } },
        };
      }
      return { body: { ok: true, op, params } };
    },
  });

  const { client, transport } = await connectStdio(dataPath, bridge.bridgePath);
  try {
    // 1. Live read parity hits GET /v1/state/focus and unwraps Rust's { ok: true, data } wire envelope
    const focusLive = await client.callTool({ name: 'focus_get_day_plan', arguments: {} });
    assert.notEqual(focusLive.isError, true);
    const focusParsed = JSON.parse(readToolText(focusLive));
    assert.equal(focusParsed.ok, undefined);
    assert.equal(focusParsed.data, undefined);
    assert.equal(focusParsed.source, 'live_bridge');
    assert.equal(focusParsed.activeTimer.isRunning, true);

    // 2. Populate loader disk cache before write (0 tasks currently on disk)
    const beforeTasksRes = await client.callTool({ name: 'plan_list_tasks', arguments: { status: 'all' } });
    const beforeTasks = JSON.parse(readToolText(beforeTasksRes));
    assert.equal(beforeTasks.total, 0);

    // 3. Rotate bearer token right after /v1/hello -> 401 -> auto-reload -> retry succeeds with Content-Length!
    const createRes = await client.callTool({
      name: 'plan_create_task',
      arguments: { title: 'Synced Task', bucket: 'today', estimatedPomodoros: 2 },
    });
    assert.notEqual(createRes.isError, true);
    const created = JSON.parse(readToolText(createRes));
    assert.equal(created.ok, undefined);
    assert.equal(created.data, undefined);
    assert.equal(created.task.title, 'Synced Task');

    const writeReqs = bridge.recordedRequests.filter((r) => r.url === '/v1/write');
    assert.equal(writeReqs.length, 2);
    assert.equal(writeReqs[1].headers['transfer-encoding'], undefined);
    assert.ok(Number(writeReqs[1].headers['content-length']) > 0);

    // 4. Read-after-write clears loader cache immediately
    const afterTasksRes = await client.callTool({ name: 'plan_list_tasks', arguments: { status: 'all' } });
    const afterTasks = JSON.parse(readToolText(afterTasksRes));
    assert.equal(afterTasks.total, 1);
    assert.equal(afterTasks.items[0].title, 'Synced Task');

    // 5. Delete gate (403) surfaces cleanly as isError
    const deleteBlocked = await client.callTool({
      name: 'plan_delete_task',
      arguments: { taskId: 't-disk-after-write', confirm: true },
    });
    assert.equal(deleteBlocked.isError, true);
    assert.match(readToolText(deleteBlocked), /disabled/i);

    // 6. Zod/input bounds reject invalid input before sending to bridge
    const badHabitUpdate = await client.callTool({
      name: 'focus_update_habit',
      arguments: { habitId: 'h-1' },
    });
    assert.equal(badHabitUpdate.isError, true);
    assert.match(readToolText(badHabitUpdate), /name or status/i);

    // 6b. Destructive sub-operations require confirm: true at tool boundary before calling bridge
    const writeCountBeforeConfirmCheck = bridge.recordedRequests.filter((r) => r.url === '/v1/write').length;
    const unconfirmedTodoRem = await client.callTool({
      name: 'plan_update_task',
      arguments: { taskId: 't-disk-after-write', todoOps: { removeIds: ['td-1'] } },
    });
    assert.equal(unconfirmedTodoRem.isError, true);
    assert.match(readToolText(unconfirmedTodoRem), /confirm/i);

    const unconfirmedCommentRem = await client.callTool({
      name: 'plan_update_task',
      arguments: { taskId: 't-disk-after-write', commentOps: { removeIds: ['cm-1'] } },
    });
    assert.equal(unconfirmedCommentRem.isError, true);
    assert.match(readToolText(unconfirmedCommentRem), /confirm/i);

    const unconfirmedResetAuto = await client.callTool({
      name: 'focus_update_day_plan',
      arguments: { action: 'reset_auto' },
    });
    assert.equal(unconfirmedResetAuto.isError, true);
    assert.match(readToolText(unconfirmedResetAuto), /confirm/i);

    const emptySetPlanExplicit = await client.callTool({
      name: 'focus_update_day_plan',
      arguments: { action: 'set_plan', taskIds: [] },
    });
    assert.equal(emptySetPlanExplicit.isError, true);
    assert.match(readToolText(emptySetPlanExplicit), /reset_auto/i);

    const emptySetPlanImplicit = await client.callTool({
      name: 'focus_update_day_plan',
      arguments: { taskIds: [] },
    });
    assert.equal(emptySetPlanImplicit.isError, true);
    assert.match(readToolText(emptySetPlanImplicit), /reset_auto/i);

    const nonLocalTodayPlan = await client.callTool({
      name: 'focus_update_day_plan',
      arguments: { action: 'set_plan', taskIds: ['t-disk-after-write'], today: '2099-01-01' },
    });
    assert.equal(nonLocalTodayPlan.isError, true);
    assert.match(readToolText(nonLocalTodayPlan), /today/i);

    assert.equal(
      bridge.recordedRequests.filter((r) => r.url === '/v1/write').length,
      writeCountBeforeConfirmCheck,
    );

    // 7. Canonicalized (>160-char ~hash) IDs pass idSchema and forward cleanly to bridge
    const canonicalId = 'task-prefix~a1b2c3d4~200';
    const updCanonical = await client.callTool({
      name: 'plan_update_task',
      arguments: { taskId: canonicalId, bucket: 'this_week' },
    });
    assert.notEqual(updCanonical.isError, true);
    const lastWrite = bridge.recordedRequests.filter((r) => r.url === '/v1/write').at(-1)!;
    assert.equal(JSON.parse(lastWrite.body).params.taskId, canonicalId);
  } finally {
    await transport.close();
    await bridge.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Closed app errors cleanly on writes while focus_get_day_plan falls back to disk_ranked', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-wb-closed-'));
  const dataPath = path.join(dir, 'myokr-data.automerge');
  const missingBridgePath = path.join(dir, 'nonexistent-bridge.json');
  await fs.writeFile(
    dataPath,
    makeSeedAutomergeBytes([
      {
        id: 't-offline',
        title: 'Offline Task',
        estimatedPomodoros: 2,
        completedPomodoros: 0,
        isCompleted: false,
        bucket: 'today',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ]),
  );

  const { client, transport } = await connectStdio(dataPath, missingBridgePath);
  try {
    const writeRes = await client.callTool({
      name: 'plan_create_task',
      arguments: { title: 'Requires desktop' },
    });
    assert.equal(writeRes.isError, true);
    assert.match(readToolText(writeRes), /not running|Open myOKR/i);

    const focusDisk = await client.callTool({ name: 'focus_get_day_plan', arguments: {} });
    assert.notEqual(focusDisk.isError, true);
    const parsed = JSON.parse(readToolText(focusDisk));
    assert.equal(parsed.source, 'disk_ranked');
    assert.equal(parsed.nowTask.title, 'Offline Task');
  } finally {
    await transport.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Cached bridge connection re-verifies /v1/hello HMAC on reuse to defeat port-squatter takeover', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-wb-rehello-'));
  const dataPath = path.join(dir, 'myokr-data.automerge');
  await fs.writeFile(dataPath, makeSeedAutomergeBytes());

  const bridge = await startMockAuthenticatedBridge(dir);
  const { client, transport } = await connectStdio(dataPath, bridge.bridgePath);
  let squatterServer: http.Server | null = null;
  try {
    // Prime cachedConnection with a verified live read
    const initial = await client.callTool({ name: 'focus_get_day_plan', arguments: {} });
    assert.notEqual(initial.isError, true);

    // Stop legitimate bridge without deleting discovery file and spawn squatter on the exact same port
    const hijackedPort = bridge.port;
    const staleInstanceId = bridge.instanceId;
    await bridge.close();

    const squatterRequests: Array<{ method: string; url: string; auth?: string }> = [];
    squatterServer = http.createServer((req, res) => {
      squatterRequests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: req.headers.authorization,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: 1,
        instanceId: staleInstanceId,
        pid: process.pid,
        deleteEnabled: false,
        hmac: 'ff'.repeat(32),
      }));
    });
    await new Promise<void>((resolve) => squatterServer!.listen(hijackedPort, '127.0.0.1', () => resolve()));

    const writeRes = await client.callTool({
      name: 'plan_create_task',
      arguments: { title: 'Must not leak bearer token to port squatter' },
    });
    assert.equal(writeRes.isError, true);
    assert.match(readToolText(writeRes), /HMAC|identity verification/i);
    assert.ok(squatterRequests.length >= 1);
    for (const r of squatterRequests) {
      assert.equal(r.method, 'GET');
      assert.match(r.url, /^\/v1\/hello\?nonce=/);
      assert.equal(r.auth, undefined);
    }
  } finally {
    await transport.close();
    if (squatterServer) {
      await new Promise<void>((resolve) => squatterServer!.close(() => resolve()));
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('resolveBridgeDiscoveryCandidates uses LOCALAPPDATA (non-roaming) on Windows', () => {
  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const prevLocalAppData = process.env.LOCALAPPDATA;
  const prevAppData = process.env.APPDATA;
  const prevExplicit = process.env.MYOKR_BRIDGE_PATH;
  try {
    delete process.env.MYOKR_BRIDGE_PATH;
    process.env.LOCALAPPDATA = 'C:\\Users\\Test\\AppData\\Local';
    process.env.APPDATA = 'C:\\Users\\Test\\AppData\\Roaming';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

    const candidates = resolveBridgeDiscoveryCandidates();
    assert.ok(candidates.length >= 2);
    assert.ok(candidates[0].includes('AppData\\Local'), `Expected LOCALAPPDATA path, got ${candidates[0]}`);
    assert.ok(!candidates[0].includes('Roaming'), `Must not use APPDATA Roaming, got ${candidates[0]}`);
  } finally {
    if (prevPlatform) Object.defineProperty(process, 'platform', prevPlatform);
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    if (prevExplicit === undefined) delete process.env.MYOKR_BRIDGE_PATH;
    else process.env.MYOKR_BRIDGE_PATH = prevExplicit;
  }
});
