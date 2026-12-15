import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import * as Automerge from '@automerge/automerge';
import { toPlainValue } from '../../src/lib/normalizers';
import {
  AutomergeDecodeError,
  decodeAutomergeBytes,
  splitAutomergeChunks,
} from '../src/chunk-decoder';

const MAGIC = [0x85, 0x6f, 0x4a, 0x83] as const;

function buildRawChunk(chunkType: number, varintBytes: number[], payload: number[]): Uint8Array {
  return Uint8Array.from([...MAGIC, 0, 0, 0, 0, chunkType, ...varintBytes, ...payload]);
}

test('decodeAutomergeBytes decodes single snapshot and flattens Automerge primitives', async () => {
  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, (d) => {
    d.name = new Automerge.ImmutableString('Q2 Plan');
    d.count = new Automerge.Counter(4);
    d.big = new Automerge.Uint(42);
    d.nested = { ok: true, items: ['a', 'b'] };
  });

  const saved = Automerge.save(doc);
  Automerge.free(doc);

  const decoded = (await decodeAutomergeBytes(saved)) as Record<string, unknown>;
  assert.equal(decoded.name, 'Q2 Plan');
  assert.equal(decoded.count, 4);
  assert.equal(decoded.big, 42);
  assert.deepEqual(decoded.nested, { ok: true, items: ['a', 'b'] });
});

test('decodeAutomergeBytes handles multi-chunk incremental streams and ignores decoy magic bytes in payload', async () => {
  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, (d) => {
    d.tasks = [{ id: 't1', title: 'Initial' }];
    // Decoy Automerge magic bytes inside binary payload must not confuse chunk framing
    d.decoy = Uint8Array.from([...MAGIC, 0x00, 0x01, 0x02, 0x03]);
  });

  const snapshot = Automerge.save(doc);

  doc = Automerge.change(doc, (d) => {
    const tasks = d.tasks as Array<{ id: string; title: string }>;
    tasks.push({ id: 't2', title: 'Incremental' });
  });
  const inc1 = Automerge.saveIncremental(doc);

  doc = Automerge.change(doc, (d) => {
    d.version = 3;
  });
  const inc2 = Automerge.saveIncremental(doc);
  Automerge.free(doc);

  const combined = new Uint8Array(snapshot.length + inc1.length + inc2.length);
  combined.set(snapshot, 0);
  combined.set(inc1, snapshot.length);
  combined.set(inc2, snapshot.length + inc1.length);

  const chunks = splitAutomergeChunks(combined);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].chunkType, 0);
  assert.equal(chunks[1].chunkType, 1);
  assert.equal(chunks[2].chunkType, 1);

  const decoded = (await decodeAutomergeBytes(combined)) as {
    tasks: Array<{ id: string; title: string }>;
    decoy: number[];
    version: number;
  };
  assert.equal(decoded.version, 3);
  assert.deepEqual(decoded.decoy, [...MAGIC, 0x00, 0x01, 0x02, 0x03]);
  assert.deepEqual(
    decoded.tasks.map((t) => t.id),
    ['t1', 't2'],
  );
});

test('decodeAutomergeBytes decodes change-first stream without leading snapshot chunk', async () => {
  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, (d) => {
    d.title = 'First change chunk only';
  });
  const inc = Automerge.saveIncremental(doc);
  Automerge.free(doc);

  const chunks = splitAutomergeChunks(inc);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].chunkType, 1);

  const decoded = (await decodeAutomergeBytes(inc)) as { title: string };
  assert.equal(decoded.title, 'First change chunk only');
});

test('splitAutomergeChunks rejects empty, malformed magic, overflowing/unterminated varint, and truncated payloads', () => {
  assert.throws(() => splitAutomergeChunks(new Uint8Array(0)), AutomergeDecodeError);
  assert.throws(() => splitAutomergeChunks(Uint8Array.from([1, 2, 3])), AutomergeDecodeError);
  assert.throws(
    () => splitAutomergeChunks(Uint8Array.from([0x00, 0x6f, 0x4a, 0x83, 0, 0, 0, 0, 0, 1, 0])),
    /magic header/,
  );

  // 8-byte varint exceeds MAX_VARINT_BYTES (7)
  const longVarint = buildRawChunk(0, [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01], [0]);
  assert.throws(() => splitAutomergeChunks(longVarint), /varint exceeds/);

  // 7-byte max varint framing parses if payload matches, or fails cleanly on short payload
  const maxSevenByteVarint = buildRawChunk(0, [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01], [0]);
  assert.throws(() => splitAutomergeChunks(maxSevenByteVarint), /Truncated Automerge chunk payload/);

  // Unterminated varint with MSB still set
  const unterminated = buildRawChunk(0, [0x81, 0x81], []);
  assert.throws(() => splitAutomergeChunks(unterminated), /Unterminated chunk length varint/);

  // Truncated payload: varint says 10 bytes, only 2 present
  const truncatedPayload = buildRawChunk(0, [10], [0x01, 0x02]);
  assert.throws(() => splitAutomergeChunks(truncatedPayload), /Truncated Automerge chunk payload/);

  // Valid 0-length payload chunk frame splits without error (though Automerge rejects empty payload)
  const zeroPayload = buildRawChunk(0, [0x00], []);
  assert.equal(splitAutomergeChunks(zeroPayload).length, 1);
});

test('decodeAutomergeBytes handles corrupt non-snapshot chunk without leaving poisoned state and decodes real chunkType=2 compressed changes', async () => {
  const corruptChange = buildRawChunk(1, [4], [1, 2, 3, 4]);
  await assert.rejects(() => decodeAutomergeBytes(corruptChange), AutomergeDecodeError);

  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, (d) => {
    d.large = 'compressible-'.repeat(40);
  });
  const inc = Automerge.saveIncremental(doc);
  Automerge.free(doc);

  // Extract raw change payload after magic(4) + checksum(4) + type(1) + ULEB128(len)
  let p = 9;
  while (inc[p++] & 0x80) {
    // advance past varint
  }
  const deflatedPayload = zlib.deflateRawSync(inc.subarray(p));
  const lenBytes: number[] = [];
  let n = deflatedPayload.length;
  do {
    let b = n & 0x7f;
    n >>= 7;
    if (n > 0) b |= 0x80;
    lenBytes.push(b);
  } while (n > 0);
  const compressedChunk = Uint8Array.from([
    ...MAGIC,
    inc[4], inc[5], inc[6], inc[7],
    2,
    ...lenBytes,
    ...deflatedPayload,
  ]);

  const chunks = splitAutomergeChunks(compressedChunk);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].chunkType, 2);

  const decoded = (await decodeAutomergeBytes(compressedChunk)) as { large: string };
  assert.equal(decoded.large, 'compressible-'.repeat(40));
});

test('decodeAutomergeBytes decodes 5001-chunk stream quickly via batched incremental loading', async () => {
  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, (d) => {
    d.items = [];
  });
  const parts: Uint8Array[] = [Automerge.save(doc)];
  for (let i = 0; i < 5000; i++) {
    doc = Automerge.change(doc, (d) => {
      (d.items as Array<{ id: string; v: number }>).push({ id: `t-${i}`, v: i });
    });
    parts.push(Automerge.saveIncremental(doc));
  }
  Automerge.free(doc);

  const combined = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.length;
  }

  const t0 = performance.now();
  const decoded = (await decodeAutomergeBytes(combined)) as { items: Array<{ id: string; v: number }> };
  const elapsedMs = performance.now() - t0;

  assert.equal(decoded.items.length, 5000);
  assert.equal(decoded.items[4999]?.id, 't-4999');
  assert.ok(elapsedMs < 1500, `Expected batched decode under 1500ms, took ${Math.round(elapsedMs)}ms`);
});

test('decodeAutomergeBytes rejects compressed bombs whose decoded content exceeds memory budget', async () => {
  let doc = Automerge.init<Record<string, unknown>>();
  const chunkStr = new Automerge.ImmutableString('a'.repeat(1024 * 1024));
  doc = Automerge.change(doc, (d) => {
    // 18 MiB total decoded characters compresses to ~18 KiB on disk
    d.bomb = Array.from({ length: 18 }, () => chunkStr);
  });
  const saved = Automerge.save(doc);
  Automerge.free(doc);
  assert.ok(saved.length < 100 * 1024);

  await assert.rejects(() => decodeAutomergeBytes(saved), (err) => {
    assert.ok(err instanceof AutomergeDecodeError);
    assert.match(err.message, /budget|exceeds/i);
    return true;
  });
});

test('toPlainValue preserves shared DAG nodes, breaks true cycles, strips undefined/NaN, and unwraps Automerge wrappers', () => {
  const sharedObj = { id: 'shared-1', val: 10 };
  const sharedArr = ['2026-12-01'];
  const cyclic: Record<string, unknown> = { name: 'root' };
  cyclic.self = cyclic;

  const plain = toPlainValue({
    a: sharedObj,
    b: sharedObj,
    arr1: sharedArr,
    arr2: sharedArr,
    sparse: [1, undefined, 2, NaN, Infinity],
    nanNum: NaN,
    infNum: Infinity,
    imm: new Automerge.ImmutableString('hello'),
    ctr: new Automerge.Counter(7),
    u: { [Symbol.for('_am_uint')]: true, value: 42 },
    cyclic,
  }) as Record<string, unknown>;

  assert.deepEqual(plain.a, { id: 'shared-1', val: 10 });
  assert.deepEqual(plain.b, { id: 'shared-1', val: 10 });
  assert.deepEqual(plain.arr1, ['2026-12-01']);
  assert.deepEqual(plain.arr2, ['2026-12-01']);
  assert.deepEqual(plain.sparse, [1, 2]);
  assert.equal('nanNum' in plain, false);
  assert.equal('infNum' in plain, false);
  assert.equal(plain.imm, 'hello');
  assert.equal(plain.ctr, 7);
  assert.equal(plain.u, 42);
  assert.deepEqual(plain.cyclic, { name: 'root', self: {} });
});

test('decodeAutomergeBytes rejects incomplete dependency graphs via getMissingDeps', async () => {
  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, (d) => {
    d.step = 1;
  });
  const c1 = Automerge.saveIncremental(doc);

  doc = Automerge.change(doc, (d) => {
    d.step = 2;
  });
  // Intentionally discard c2 to create a dependency gap
  Automerge.saveIncremental(doc);

  doc = Automerge.change(doc, (d) => {
    d.step = 3;
  });
  const c3 = Automerge.saveIncremental(doc);
  Automerge.free(doc);

  // Gap: c1 + c3 (missing c2)
  const gapped = new Uint8Array(c1.length + c3.length);
  gapped.set(c1, 0);
  gapped.set(c3, c1.length);

  await assert.rejects(() => decodeAutomergeBytes(gapped), (err) => {
    assert.ok(err instanceof AutomergeDecodeError);
    assert.match(err.message, /incomplete/i);
    return true;
  });

  // Orphan: only c3 without c1 or c2
  await assert.rejects(() => decodeAutomergeBytes(c3), (err) => {
    assert.ok(err instanceof AutomergeDecodeError);
    assert.match(err.message, /incomplete/i);
    return true;
  });
});
