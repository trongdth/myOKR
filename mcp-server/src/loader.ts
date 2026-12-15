import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { AppState } from '../../src/lib/domain-types';
import { emptyAppState, normalizeAppState } from '../../src/lib/normalizers';
import { AutomergeDecodeError, decodeAutomergeBytes } from './chunk-decoder';
import { resolveDataPath } from './path';

const MAX_FILE_BYTES = 100n * 1024n * 1024n; // 100 MiB safety ceiling
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EAGAIN', 'EACCES', 'EPERM']);

export class LoaderError extends Error {
  readonly dataPath: string;
  readonly hasBackup: boolean;

  constructor(message: string, dataPath: string, hasBackup = false) {
    super(message);
    this.name = 'LoaderError';
    this.dataPath = dataPath;
    this.hasBackup = hasBackup;
  }
}

export interface LoadedStateResult {
  exists: boolean;
  dataPath: string;
  state: Readonly<AppState>;
  fromCache: boolean;
  message?: string;
}

interface CacheEntry {
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  state: Readonly<AppState>;
}

const stateCache = new Map<string, CacheEntry>();

export function clearLoaderCache(): void {
  stateCache.clear();
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

const DETERMINISTIC_EPOCH_ISO = '1970-01-01T00:00:00.000Z';

const deterministicFallbackId = (kind: string, index: number): string => `missing-${kind}-${index}`;

async function hasBackupFile(dataPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(`${dataPath}.bak`);
    return st.isFile();
  } catch {
    return false;
  }
}

class TornReadError extends Error {}

function errCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
}

function isSameStat(a: CacheEntry | { dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }, b: { dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }): boolean {
  return a.dev === b.dev
    && a.ino === b.ino
    && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs
    && a.size === b.size;
}

/**
 * Open `myokr-data.automerge` strictly read-only with atomic file-handle stat
 * TOCTOU checks, torn-read retries (`2 x 250ms`), and frozen stat-cache.
 */
export async function loadMyOkrState(opts: {
  dataPath?: string;
  cache?: boolean;
  retryDelayMs?: number;
  maxRetries?: number;
} = {}): Promise<LoadedStateResult> {
  const dataPath = opts.dataPath ?? resolveDataPath();
  const useCache = opts.cache !== false;
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  let lastError: unknown = null;

  const openFlags = process.platform === 'win32'
    ? 'r'
    : fsConstants.O_RDONLY | fsConstants.O_NONBLOCK;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let fh: fs.FileHandle | null = null;
    try {
      fh = await fs.open(dataPath, openFlags);
      const st1 = await fh.stat({ bigint: true });

      if (!st1.isFile()) {
        throw new LoaderError(`Data path is not a regular file: ${dataPath}`, dataPath);
      }
      if (st1.size > MAX_FILE_BYTES) {
        throw new LoaderError(`Data file exceeds 100 MiB safety limit (${st1.size} bytes): ${dataPath}`, dataPath);
      }
      if (st1.size === 0n) {
        throw new TornReadError('Data file is empty');
      }

      if (useCache) {
        const cached = stateCache.get(dataPath);
        if (cached && isSameStat(cached, st1)) {
          return { exists: true, dataPath, state: cached.state, fromCache: true };
        }
      }

      const bytes = await fh.readFile();
      const st2 = await fh.stat({ bigint: true });
      if (!isSameStat(st1, st2)) {
        throw new TornReadError('File modified while reading');
      }

      const rawDoc = await decodeAutomergeBytes(bytes);
      const state = deepFreeze(
        normalizeAppState(rawDoc, {
          fallbackId: deterministicFallbackId,
          nowIso: DETERMINISTIC_EPOCH_ISO,
        }),
      );

      if (useCache) {
        stateCache.set(dataPath, {
          dev: st2.dev,
          ino: st2.ino,
          mtimeNs: st2.mtimeNs,
          ctimeNs: st2.ctimeNs,
          size: st2.size,
          state,
        });
      }

      return { exists: true, dataPath, state, fromCache: false };
    } catch (err) {
      lastError = err;
      const code = errCode(err);

      if (code === 'ENOENT') {
        stateCache.delete(dataPath);
        return {
          exists: false,
          dataPath,
          state: deepFreeze(emptyAppState()),
          fromCache: false,
          message: `No myokr-data.automerge found yet at ${dataPath}. Launch myOKR once to initialize data.`,
        };
      }

      if (code === 'EISDIR' || code === 'ENOTDIR') {
        stateCache.delete(dataPath);
        throw new LoaderError(`Invalid data path (${code}): ${dataPath}`, dataPath);
      }

      if (err instanceof LoaderError) {
        stateCache.delete(dataPath);
        throw err;
      }

      // On Windows, opening a directory can yield EPERM/EACCES; check before retrying.
      if (code && RETRYABLE_FS_CODES.has(code)) {
        try {
          const st = await fs.stat(dataPath);
          if (!st.isFile()) {
            stateCache.delete(dataPath);
            throw new LoaderError(`Data path is not a regular file: ${dataPath}`, dataPath);
          }
        } catch (statErr) {
          if (statErr instanceof LoaderError) throw statErr;
        }
      }

      const retryable =
        err instanceof AutomergeDecodeError ||
        err instanceof TornReadError ||
        (code !== undefined && RETRYABLE_FS_CODES.has(code));

      if (!retryable || attempt >= maxRetries) {
        break;
      }
      await delay(retryDelayMs);
    } finally {
      if (fh) {
        try {
          await fh.close();
        } catch {
          // ignore close errors
        }
      }
    }
  }

  stateCache.delete(dataPath);
  const hasBak = await hasBackupFile(dataPath);
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  const bakNote = hasBak
    ? ` A backup file exists at ${dataPath}.bak (not loaded automatically to avoid serving stale data).`
    : '';
  throw new LoaderError(
    `Failed to read or decode ${dataPath}: ${reason}.${bakNote}`,
    dataPath,
    hasBak,
  );
}
