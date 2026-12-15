import * as Automerge from '@automerge/automerge/slim';
import { automergeWasmBase64 } from '@automerge/automerge/automerge.wasm.base64';
import { toPlainValue } from '../../src/lib/normalizers';

const MAGIC_0 = 0x85;
const MAGIC_1 = 0x6f;
const MAGIC_2 = 0x4a;
const MAGIC_3 = 0x83;
const MAX_VARINT_BYTES = 7;
const MAX_CHUNKS = 100_000;

export class AutomergeDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AutomergeDecodeError';
  }
}

export interface AutomergeChunk {
  chunkType: number;
  bytes: Uint8Array;
}

let wasmInitPromise: Promise<void> | null = null;

export async function ensureAutomergeWasm(): Promise<void> {
  if (!wasmInitPromise) {
    wasmInitPromise = Automerge.initializeBase64Wasm(automergeWasmBase64).catch((err) => {
      wasmInitPromise = null;
      throw err;
    });
  }
  return wasmInitPromise;
}

/**
 * Split an Automerge binary stream into chunks using length-prefixed framing:
 *   magic(4: 85 6F 4A 83) + checksum(4) + chunkType(1) + ULEB128(length) + payload(length)
 * Avoids scanning raw bytes for magic headers (which could false-match inside payload data).
 */
export function splitAutomergeChunks(bytes: Uint8Array): AutomergeChunk[] {
  if (!bytes || bytes.length === 0) {
    throw new AutomergeDecodeError('Automerge binary buffer is empty');
  }

  const chunks: AutomergeChunk[] = [];
  let offset = 0;

  while (offset < bytes.length) {
    if (chunks.length >= MAX_CHUNKS) {
      throw new AutomergeDecodeError(`Exceeded maximum Automerge chunk count (${MAX_CHUNKS})`);
    }
    // Minimum chunk header: 4 magic + 4 checksum + 1 chunkType + >=1 varint byte = 10 bytes
    if (offset + 10 > bytes.length) {
      throw new AutomergeDecodeError(`Truncated Automerge chunk header at offset ${offset}`);
    }
    if (
      bytes[offset] !== MAGIC_0 ||
      bytes[offset + 1] !== MAGIC_1 ||
      bytes[offset + 2] !== MAGIC_2 ||
      bytes[offset + 3] !== MAGIC_3
    ) {
      throw new AutomergeDecodeError(`Invalid Automerge chunk magic header at offset ${offset}`);
    }

    const chunkType = bytes[offset + 8];
    let pos = offset + 9;
    let payloadLength = 0;
    let multiplier = 1;
    let varintBytes = 0;
    let terminated = false;

    while (pos < bytes.length) {
      varintBytes++;
      // MAX_VARINT_BYTES = 7 caps payloadLength at 2^49 - 1 (< Number.MAX_SAFE_INTEGER)
      if (varintBytes > MAX_VARINT_BYTES) {
        throw new AutomergeDecodeError(`Chunk length varint exceeds ${MAX_VARINT_BYTES} bytes at offset ${offset}`);
      }
      const b = bytes[pos++];
      payloadLength += (b & 0x7f) * multiplier;
      if ((b & 0x80) === 0) {
        terminated = true;
        break;
      }
      multiplier *= 128;
    }

    if (!terminated) {
      throw new AutomergeDecodeError(`Unterminated chunk length varint at offset ${offset}`);
    }
    if (payloadLength > bytes.length - pos) {
      throw new AutomergeDecodeError(
        `Truncated Automerge chunk payload at offset ${offset}: expected ${payloadLength} bytes, have ${bytes.length - pos}`,
      );
    }

    const end = pos + payloadLength;
    chunks.push({
      chunkType,
      bytes: bytes.subarray(offset, end),
    });
    offset = end;
  }

  if (chunks.length === 0) {
    throw new AutomergeDecodeError('No Automerge chunks found');
  }
  return chunks;
}

/**
 * Decode an Automerge binary chunk-by-chunk to avoid WASM OOM on uncompacted
 * multi-chunk files, verify zero missing dependencies, flatten to plain JS,
 * and free the WASM document handle immediately.
 */
export async function decodeAutomergeBytes(bytes: Uint8Array): Promise<unknown> {
  await ensureAutomergeWasm();
  const chunks = splitAutomergeChunks(bytes);

  let doc: Automerge.Doc<Record<string, unknown>> | null = null;
  try {
    const first = chunks[0];
    if (first.chunkType === 0) {
      doc = Automerge.load<Record<string, unknown>>(first.bytes);
    } else {
      doc = Automerge.init<Record<string, unknown>>();
      doc = Automerge.loadIncremental<Record<string, unknown>>(doc, first.bytes);
    }

    for (let i = 1; i < chunks.length; i++) {
      doc = Automerge.loadIncremental(doc, chunks[i].bytes);
    }

    const missing = Automerge.getMissingDeps(doc, Automerge.getHeads(doc));
    if (missing.length > 0) {
      throw new AutomergeDecodeError(`Automerge document is incomplete (${missing.length} missing dependencies)`);
    }

    return toPlainValue(doc);
  } catch (err) {
    if (err instanceof AutomergeDecodeError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new AutomergeDecodeError(`Failed to decode Automerge binary: ${msg}`);
  } finally {
    if (doc) {
      try {
        Automerge.free(doc);
      } catch {
        // Ignore cleanup failure if WASM threw while invalidating handle
      }
    }
  }
}
