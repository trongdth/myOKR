import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as Automerge from '@automerge/automerge';
import {
  normalizeAppState,
  normalizeDailyRecord,
  normalizeKeyResult,
  normalizeReview,
  normalizeTask,
} from '../../src/lib/normalizers';
import { clearLoaderCache, LoaderError, loadMyOkrState } from '../src/loader';
import { resolveDataPath } from '../src/path';

function makeAutomergeBytes(build: (d: Record<string, unknown>) => void): Uint8Array {
  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, build);
  const bytes = Automerge.save(doc);
  Automerge.free(doc);
  return bytes;
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-loader-test-'));
  try {
    await fn(dir);
  } finally {
    clearLoaderCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('resolveDataPath handles platforms, XDG fallbacks, tilde expansion, and MYOKR_DATA_PATH override', () => {
  assert.equal(
    resolveDataPath({}, 'darwin', '/Users/alice', '/work'),
    '/Users/alice/Library/Application Support/com.trongdth.myokr/myokr-data.automerge',
  );

  assert.equal(
    resolveDataPath({ APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' }, 'win32', 'C:\\Users\\Alice', 'C:\\work'),
    'C:\\Users\\Alice\\AppData\\Roaming\\com.trongdth.myokr\\myokr-data.automerge',
  );
  assert.equal(
    resolveDataPath({ APPDATA: '   ' }, 'win32', 'C:\\Users\\Alice', 'C:\\work'),
    'C:\\Users\\Alice\\AppData\\Roaming\\com.trongdth.myokr\\myokr-data.automerge',
  );

  assert.equal(
    resolveDataPath({ XDG_DATA_HOME: '/custom/xdg' }, 'linux', '/home/alice', '/work'),
    '/custom/xdg/com.trongdth.myokr/myokr-data.automerge',
  );
  // Relative XDG_DATA_HOME per spec must fall back to ~/.local/share
  assert.equal(
    resolveDataPath({ XDG_DATA_HOME: 'relative/path' }, 'linux', '/home/alice', '/work'),
    '/home/alice/.local/share/com.trongdth.myokr/myokr-data.automerge',
  );

  assert.equal(
    resolveDataPath({ MYOKR_DATA_PATH: '  ~/fixtures/data.automerge  ' }, 'darwin', '/Users/alice', '/work'),
    '/Users/alice/fixtures/data.automerge',
  );
  assert.equal(
    resolveDataPath({ MYOKR_DATA_PATH: 'rel/data.automerge' }, 'linux', '/home/alice', '/work'),
    '/work/rel/data.automerge',
  );
});

test('loadMyOkrState returns exists=false with frozen empty state on ENOENT', async () => {
  await withTempDir(async (dir) => {
    const missingPath = path.join(dir, 'missing.automerge');
    const res = await loadMyOkrState({ dataPath: missingPath });
    assert.equal(res.exists, false);
    assert.equal(res.fromCache, false);
    assert.equal(res.dataPath, missingPath);
    assert.match(res.message ?? '', /No myokr-data\.automerge found/);
    assert.ok(Object.isFrozen(res.state));
    assert.ok(Object.isFrozen(res.state.settings));
    assert.deepEqual(res.state.tasks, []);
  });
});

test('loadMyOkrState fails fast on directory, ENOTDIR, and >100MiB files', async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(() => loadMyOkrState({ dataPath: dir }), (err) => {
      assert.ok(err instanceof LoaderError);
      assert.match(err.message, /Invalid data path|not a regular file/);
      return true;
    });

    const regularFile = path.join(dir, 'file');
    await fs.writeFile(regularFile, 'hi');
    await assert.rejects(() => loadMyOkrState({ dataPath: path.join(regularFile, 'child.automerge') }), (err) => {
      assert.ok(err instanceof LoaderError);
      assert.match(err.message, /ENOTDIR/);
      return true;
    });

    const hugeFile = path.join(dir, 'huge.automerge');
    const fh = await fs.open(hugeFile, 'w');
    try {
      await fh.truncate(100 * 1024 * 1024 + 1);
    } finally {
      await fh.close();
    }
    await assert.rejects(() => loadMyOkrState({ dataPath: hugeFile }), (err) => {
      assert.ok(err instanceof LoaderError);
      assert.match(err.message, /100 MiB/);
      return true;
    });

    if (process.platform !== 'win32') {
      const fifoPath = path.join(dir, 'pipe.automerge');
      const mkfifo = spawnSync('mkfifo', [fifoPath]);
      if (mkfifo.status === 0) {
        await assert.rejects(() => loadMyOkrState({ dataPath: fifoPath }), (err) => {
          assert.ok(err instanceof LoaderError);
          assert.match(err.message, /not a regular file/i);
          return true;
        });
      }
    }
  });
});

test('loadMyOkrState retries torn reads and reports .bak presence without reading backup', async () => {
  await withTempDir(async (dir) => {
    const dataPath = path.join(dir, 'myokr-data.automerge');
    await fs.writeFile(dataPath, new Uint8Array(0));

    const validBytes = makeAutomergeBytes((d) => {
      d.tasks = [{ id: 'task-recovered', title: 'Recovered task' }];
    });

    // Simulate concurrent writer finishing mid-retry
    setTimeout(() => {
      void fs.writeFile(dataPath, validBytes);
    }, 20);

    const recovered = await loadMyOkrState({ dataPath, retryDelayMs: 25, maxRetries: 4 });
    assert.equal(recovered.exists, true);
    assert.equal(recovered.state.tasks[0]?.id, 'task-recovered');

    // Persistent corruption should fail and mention .bak without loading .bak
    clearLoaderCache();
    const corruptPath = path.join(dir, 'corrupt.automerge');
    const bakPath = `${corruptPath}.bak`;
    await fs.writeFile(corruptPath, Uint8Array.from([1, 2, 3, 4]));
    await fs.writeFile(
      bakPath,
      makeAutomergeBytes((d) => {
        d.tasks = [{ id: 'bak-only', title: 'Backup task' }];
      }),
    );

    await assert.rejects(
      () => loadMyOkrState({ dataPath: corruptPath, retryDelayMs: 5, maxRetries: 1 }),
      (err) => {
        assert.ok(err instanceof LoaderError);
        assert.equal(err.hasBackup, true);
        assert.match(err.message, /\.bak\) exists \(not loaded automatically/);
        return true;
      },
    );
  });
});

test('loadMyOkrState deep-freezes cached state, hits cache, invalidates on same-size replacement, and handles ENOENT invalidation', async () => {
  await withTempDir(async (dir) => {
    const dataPath = path.join(dir, 'cached.automerge');
    const bytesA = makeAutomergeBytes((d) => {
      d.tasks = [{ id: 't-a', title: 'Alpha-1234' }];
    });
    await fs.writeFile(dataPath, bytesA);

    const first = await loadMyOkrState({ dataPath });
    assert.equal(first.fromCache, false);
    assert.equal(first.state.tasks[0]?.title, 'Alpha-1234');
    assert.ok(Object.isFrozen(first.state));
    assert.ok(Object.isFrozen(first.state.tasks));
    assert.ok(Object.isFrozen(first.state.tasks[0]));

    const second = await loadMyOkrState({ dataPath });
    assert.equal(second.fromCache, true);
    assert.equal(second.state, first.state);

    // Replace file via atomic rename with same byte length and ensure cache invalidates
    const tmpPath = path.join(dir, 'cached.automerge.tmp');
    const bytesB = makeAutomergeBytes((d) => {
      d.tasks = [{ id: 't-a', title: 'Bravo-5678' }];
    });
    await fs.writeFile(tmpPath, bytesB);
    await fs.rename(tmpPath, dataPath);

    const third = await loadMyOkrState({ dataPath });
    assert.equal(third.fromCache, false);
    assert.equal(third.state.tasks[0]?.title, 'Bravo-5678');

    // Delete file -> cache is evicted and returns exists=false
    await fs.rm(dataPath);
    const fourth = await loadMyOkrState({ dataPath });
    assert.equal(fourth.exists, false);
    assert.equal(fourth.fromCache, false);
  });
});

test('loadMyOkrState & normalizeAppState neutralize prototype pollution, filter bad ticks, and assign deterministic missing IDs', async () => {
  const pollutedInput = JSON.parse(
    '{"__proto__":{"polluted":true},"tasks":[{"title":"Nameless task"}],"habits":[{"id":"h1","name":"Run","status":"in_progress","ticks":["2026-02-30","2026-02-28","2026-02-28"]}]}',
  ) as unknown;

  const normalized = normalizeAppState(pollutedInput, {
    fallbackId: (kind, index) => `missing-${kind}-${index}`,
  });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, '__proto__'), false);
  // A task is read under the id the app writes it by, not a position placeholder.
  assert.match(normalized.tasks[0]?.id ?? '', /^legacy-[0-9a-f]{16}$/);
  assert.deepEqual(normalized.habits[0]?.ticks, ['2026-02-28']);
  // Missing habit createdAt defaults deterministically to '' rather than current wall clock
  assert.equal(normalized.habits[0]?.createdAt, '');

  // Unknown extra fields, bad dates, and missing IDs across direct entity normalizers
  const tasksMapped = [{ title: 'A', dueDate: '2026-02-30', extraProp: 1 }, { title: 'B', dueDate: '2024-02-29' }]
    .map((t, index) => normalizeTask(t, { index }));
  assert.equal(tasksMapped[0]?.id, 'missing-task-0');
  assert.equal(tasksMapped[0]?.dueDate, undefined);
  assert.equal((tasksMapped[0] as unknown as Record<string, unknown>).extraProp, undefined);
  assert.equal(tasksMapped[1]?.id, 'missing-task-1');
  assert.equal(tasksMapped[1]?.dueDate, '2024-02-29');

  const krsMapped = [{ title: 'K1', rogue: true }, { title: 'K2' }]
    .map((k, index) => normalizeKeyResult(k, { index }));
  assert.equal(krsMapped[0]?.id, 'missing-kr-0');
  assert.equal((krsMapped[0] as unknown as Record<string, unknown>).rogue, undefined);
  assert.equal(krsMapped[1]?.id, 'missing-kr-1');

  const revBad = normalizeReview({ weekStartDate: '2026-05', weekEndDate: '2026-02-30' }, { index: 2 });
  assert.equal(revBad?.id, 'missing-review-2');
  assert.equal(revBad?.weekStartDate, '');
  assert.equal(revBad?.weekEndDate, '');

  assert.equal(normalizeDailyRecord({ date: '2026-05' })?.date, '');

  await withTempDir(async (dir) => {
    const dataPath = path.join(dir, 'automerge-norm.automerge');
    const bytes = makeAutomergeBytes((d) => {
      d.cycles = [{ name: new Automerge.ImmutableString('May') }];
      d.habits = [{
        id: new Automerge.ImmutableString('h-am'),
        name: new Automerge.ImmutableString('Read'),
        status: 'in_progress',
        ticks: ['2026-02-30', '2026-05-04'],
      }];
      d.settings = {};
      (d.settings as Record<string, unknown>).focusDuration = new Automerge.Uint(30);
    });
    await fs.writeFile(dataPath, bytes);

    const res = await loadMyOkrState({ dataPath });
    assert.equal(res.state.cycles[0]?.id, 'missing-cycle-0');
    assert.equal(res.state.cycles[0]?.name, 'May');
    // Missing month/year falls back deterministically to 1970-01 UTC (month 0, year 1970)
    assert.equal(res.state.cycles[0]?.month, 0);
    assert.equal(res.state.cycles[0]?.year, 1970);
    assert.deepEqual(res.state.habits[0]?.ticks, ['2026-05-04']);
    assert.equal(res.state.habits[0]?.createdAt, '1970-01-01T00:00:00.000Z');
    assert.equal(res.state.settings.focusDuration, 30);
  });
});

test('loadMyOkrState canonicalizes oversized IDs/timestamps consistently and scrubs OS paths from error/status messages', async () => {
  await withTempDir(async (dir) => {
    const missingPath = path.join(dir, 'missing.automerge');
    const missingRes = await loadMyOkrState({ dataPath: missingPath });
    assert.equal(missingRes.exists, false);
    assert.equal((missingRes.message ?? '').includes(dir), false);

    const corruptPath = path.join(dir, 'corrupt.automerge');
    await fs.writeFile(corruptPath, Uint8Array.from([9, 9, 9]));
    await assert.rejects(
      () => loadMyOkrState({ dataPath: corruptPath, retryDelayMs: 5, maxRetries: 0 }),
      (err) => {
        assert.ok(err instanceof LoaderError);
        assert.equal(err.message.includes(dir), false);
        assert.equal(err.dataPath, corruptPath);
        return true;
      },
    );

    // Crafted tiny Automerge doc containing a 2 MiB task.id, 2 MiB kr.id, and 2 MiB createdAt
    const hugeKrId = new Automerge.ImmutableString(`kr-${'k'.repeat(2 * 1024 * 1024)}`);
    const hugeTaskId = new Automerge.ImmutableString(`task-${'t'.repeat(2 * 1024 * 1024)}`);
    const hugeCreatedAt = new Automerge.ImmutableString(`2026-12-01T00:00:00Z-${'x'.repeat(2 * 1024 * 1024)}`);

    const bytes = makeAutomergeBytes((d) => {
      d.cycles = [{ id: 'c1', name: 'Dec', month: 11, year: 2026, isActive: true, createdAt: '2026-12-01' }];
      d.objectives = [{ id: 'o1', cycleId: 'c1', title: 'Obj', order: 0, createdAt: '2026-12-01' }];
      d.keyResults = [{
        id: hugeKrId,
        objectiveId: 'o1',
        title: 'KR',
        targetValue: 10,
        currentValue: 1,
        unit: '%',
        confidence: 'on_track',
        completionMode: 'manual',
        order: 0,
        createdAt: '2026-12-01',
        updatedAt: '2026-12-01',
      }];
      d.tasks = [{
        id: hugeTaskId,
        title: 'Task with huge ID',
        estimatedPomodoros: 1,
        completedPomodoros: 0,
        isCompleted: false,
        createdAt: hugeCreatedAt,
        keyResultId: hugeKrId,
      }];
    });
    const bombPath = path.join(dir, 'huge-ids.automerge');
    await fs.writeFile(bombPath, bytes);

    const res = await loadMyOkrState({ dataPath: bombPath });
    const krId = res.state.keyResults[0]?.id ?? '';
    const taskId = res.state.tasks[0]?.id ?? '';
    assert.ok(krId.length > 0 && krId.length <= 160, `Expected bounded kr.id <= 160, got ${krId.length}`);
    assert.ok(taskId.length > 0 && taskId.length <= 160, `Expected bounded task.id <= 160, got ${taskId.length}`);
    assert.equal(res.state.tasks[0]?.keyResultId, krId);
    assert.ok((res.state.tasks[0]?.createdAt.length ?? 999) <= 64);
  });
});
