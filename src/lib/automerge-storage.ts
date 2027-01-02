import type * as AutomergeType from '@automerge/automerge';
import { BaseDirectory, exists, readFile, writeFile } from '@tauri-apps/plugin-fs';
import { load } from '@tauri-apps/plugin-store';

import {
  DEFAULT_SETTINGS,
  type AppState,
  type DailyRecord,
  type KeyResult,
  type OKRCycle,
  type Objective,
  type PomodoroSettings,
  type PomodoroTask,
  type TimerState,
  type WalkthroughState,
  type WeeklyReview,
} from './domain-types';
import { foldLocalIntoRemote, sharesHistory } from './foreign-merge';

export type { AppState };

let AutomergeLib: typeof import('@automerge/automerge') | null = null;

async function getAutomerge() {
  if (!AutomergeLib) {
    AutomergeLib = await import('@automerge/automerge');
  }
  return AutomergeLib;
}

/**
 * Convert an Automerge scalar string or ImmutableString proxy into a plain JS string.
 */
export function plainStr(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw === undefined || raw === null) return '';
  try {
    const flat: unknown = JSON.parse(JSON.stringify(raw));
    return typeof flat === 'string' ? flat : '';
  } catch {
    return '';
  }
}

/**
 * The id of a doc element as a plain string, or '' when it has none. The phone's Rust bridge writes scalar
 * strings, which JS reads back as ImmutableString objects (typeof 'object'), so `typeof el.id === 'string'`
 * and `el.id === someId` are both false for an element it wrote. Anything that finds an element by id inside
 * a change must go through this.
 */
export function plainId(el: unknown): string {
  if (!el || typeof el !== 'object') return '';
  return plainStr((el as { id?: unknown }).id);
}

/**
 * Automerge throws an error if any property is `undefined`.
 * This recursively strips `undefined` from objects and arrays.
 */
export function sanitizeForAutomerge<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeForAutomerge) as unknown as T;
  const result: any = {};
  for (const key of Object.keys(obj as object)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if ((obj as any)[key] !== undefined) {
      result[key] = sanitizeForAutomerge((obj as any)[key]);
    }
  }
  return result;
}

// AppState is defined in ./domain-types and re-exported above.

export const AUTOMERGE_FILE = 'myokr-data.automerge';
const BACKUP_FILE = 'myokr-data.automerge.bak';
// The local file as it was just before a doc that shares no history with the
// remote was folded into it (the one merge that drops this device's own history).
// An ordinary merge, which rewrites BACKUP_FILE every sync, never touches it; only
// the next such fold does.
const PRE_FOLD_FILE = 'myokr-data.automerge.pre-fold.bak';
// Where an unloadable main file is stashed before recovery overwrites it.
// Kept on disk so the data stays recoverable offline (chunk-by-chunk
// loadIncremental can succeed where one-shot load OOMs).
const CORRUPT_FILE = 'myokr-data.automerge.corrupt';

// Set (in localStorage) when compaction rebuilds the doc with a fresh actor id.
// A compacted doc shares no history with the pre-compaction remote, so merging
// re-litigates every root key as a CRDT conflict with an unpredictable winner —
// observed silently reverting user data. While set, syncWithDropbox replaces
// the remote file instead of merging with it, then clears the flag.
export const FORCE_SYNC_OVERWRITE_FLAG = 'myokr_force_sync_overwrite';

// Compact (rebuild the doc from current state, dropping all change history) once
// the persisted file grows past this size. Automerge docs grow forever and load
// is O(history); measured on a real 9.6 MB doc, load was ~13.5 s. Compaction
// brought it to 57 KB / 57 ms. See PERFORMANCE_PLAN.md "Open question" for the
// CRDT trade-off — a .bak is written first so the step is reversible.
const COMPACTION_THRESHOLD = 2 * 1024 * 1024; // 2 MB

let currentDoc: AutomergeType.Doc<AppState> | null = null;
// Mirrors the bytes of AUTOMERGE_FILE on disk: a full save() snapshot followed
// by zero or more appended saveIncremental() chunks. Kept in memory so a write
// only ever appends its small incremental chunk instead of re-serializing the
// whole doc; bounded small by compaction. Always represents `currentDoc`.
let persistedBuffer: Uint8Array | null = null;

// Phase 0 guardrail: log Automerge timings in dev so regressions are visible.
// Compiled away in production (import.meta.env.DEV is statically false there).
function timed<T>(label: string, fn: () => T): T {
  if (!import.meta.env.DEV) return fn();
  const start = performance.now();
  const result = fn();
  console.log(`[automerge] ${label}: ${(performance.now() - start).toFixed(1)} ms`);
  return result;
}

function concatBytes(prefix: Uint8Array, suffix: Uint8Array): Uint8Array {
  const out = new Uint8Array(prefix.length + suffix.length);
  out.set(prefix, 0);
  out.set(suffix, prefix.length);
  return out;
}

// Yield to the event loop before heavy synchronous WASM work (the 5-minute
// background sync merge) so an in-flight click isn't starved. Prefers idle time
// so the merge lands between frames rather than mid-interaction.
function yieldToIdle(): Promise<void> {
  return new Promise((resolve) => {
    const ric = (window as any).requestIdleCallback as
      | ((cb: () => void, opts?: { timeout?: number }) => void)
      | undefined;
    if (typeof ric === 'function') {
      ric(() => resolve(), { timeout: 500 });
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/**
 * Rebuild a brand-new doc from the current materialized state, dropping ALL
 * change history. The result has a fresh actor id, so it can no longer CRDT-merge
 * cleanly with a peer that still holds the pre-compaction history.
 */
function compactDoc(
  Automerge: typeof import('@automerge/automerge'),
  doc: AutomergeType.Doc<AppState>,
): AutomergeType.Doc<AppState> {
  return Automerge.change<AppState>(Automerge.init<AppState>(), (d) => {
    d.cycles = doc.cycles;
    d.objectives = doc.objectives;
    d.keyResults = doc.keyResults;
    d.reviews = doc.reviews;
    d.walkthroughState = doc.walkthroughState;
    d.settings = doc.settings;
    d.tasks = doc.tasks;
    d.history = doc.history;
    d.timerState = doc.timerState;
    d.habits = doc.habits || [];
  });
}

let initPromise: Promise<AutomergeType.Doc<AppState>> | null = null;

export function initAndMigrateData(): Promise<AutomergeType.Doc<AppState>> {
  if (currentDoc) return Promise.resolve(currentDoc);
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      return await doInitAndMigrateData();
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

async function doInitAndMigrateData(): Promise<AutomergeType.Doc<AppState>> {
  if (currentDoc) return currentDoc;

  let hasAutomerge = false;
  try {
    hasAutomerge = await exists(AUTOMERGE_FILE, { baseDir: BaseDirectory.AppData });
  } catch (e) {
    console.error('Filesystem capability error checking automerge file:', e);
    // If the check fails (e.g. permission denied), do NOT proceed to migration, which would wipe data.
    throw new Error(`Fatal: Could not check filesystem. ${e}`);
  }

  const Automerge = await getAutomerge();

  if (hasAutomerge) {
    const buffer = await readFile(AUTOMERGE_FILE, { baseDir: BaseDirectory.AppData });
    let doc: AutomergeType.Doc<AppState>;
    try {
      if (!buffer || buffer.length === 0) {
        throw new Error('Local Automerge file is empty');
      }
      // Dev/test-only: simulate one transient load failure so the retry path
      // can be proven (see tests/data-corruption.spec.ts). Stripped from prod
      // bundles with the rest of the DEV hooks. Never set outside tests.
      if (import.meta.env.DEV && (window as any).__SIMULATE_TRANSIENT_LOAD_FAILURE) {
        (window as any).__SIMULATE_TRANSIENT_LOAD_FAILURE = false;
        throw new Error('Simulated transient load failure (test-only)');
      }
      doc = timed('load', () => Automerge.load<AppState>(buffer));
    } catch (e) {
      // A single load() throw is not proof of corruption: WASM init races,
      // memory pressure, or a read racing an in-flight append write can fail
      // transiently on a perfectly valid file. Discarding it would replace the
      // current doc with the stale .bak — the 2026-08-05 incident, where one
      // throw on a loadable file stashed it and wiped the day's sessions.
      // Re-read and retry once; a genuinely corrupt file fails again and
      // proceeds to the stash-and-recover path below.
      console.error('Automerge load failed; re-reading and retrying once before .bak recovery', e);
      try {
        // Let an in-flight appendIncremental write settle before re-reading.
        await new Promise((resolve) => setTimeout(resolve, 250));
        const retryBuffer = await readFile(AUTOMERGE_FILE, { baseDir: BaseDirectory.AppData });
        if (!retryBuffer || retryBuffer.length === 0) {
          throw new Error('Local Automerge file is empty (retry)');
        }
        doc = timed('load(retry)', () => Automerge.load<AppState>(retryBuffer));
      } catch (retryErr) {
        // Last-resort recovery: a truncated/corrupt main file may still have a
        // valid pre-compaction backup. Surface it loudly, never silent.
        console.error('Automerge load failed on retry; attempting .bak recovery', e, retryErr);
        let backup: Uint8Array | null = null;
        try {
          backup = await readFile(BACKUP_FILE, { baseDir: BaseDirectory.AppData });
        } catch {
          backup = null;
        }
      if (backup && backup.length > 0) {
        try {
          doc = Automerge.load<AppState>(backup);
        } catch (backupErr) {
          console.error('Automerge backup load failed, initializing new document', backupErr);
          doc = Automerge.init<AppState>();
        }
      } else {
        console.warn('No valid backup found, initializing new document');
        doc = Automerge.init<AppState>();
      }

      // The recovered doc did NOT come from `buffer`, so `buffer` must never
      // become the incremental baseline or reach the compaction path (which
      // would overwrite the good .bak with the corrupt bytes). Stash the
      // unloadable file for offline recovery, then persist the recovered doc
      // as the new main file. If the stash write fails, abort rather than
      // risk the first appendIncremental() clobbering the only copy.
      try {
        await writeFile(CORRUPT_FILE, buffer, { baseDir: BaseDirectory.AppData });
      } catch (stashErr) {
        console.error('Failed to stash corrupt Automerge file:', stashErr);
        throw new Error(`Fatal: could not preserve unloadable data file. ${stashErr}`);
      }
      const snapshot = Automerge.save(doc);
      try {
        await writeFile(AUTOMERGE_FILE, snapshot, { baseDir: BaseDirectory.AppData });
      } catch (writeErr) {
        console.error('Failed to write recovered Automerge file:', writeErr);
      }
        persistedBuffer = snapshot;
        currentDoc = doc;
        return doc;
      }
    }

    // Compaction: history has bloated the file → rebuild from current state.
    if (buffer.length > COMPACTION_THRESHOLD) {
      const compacted = timed('compact', () => compactDoc(Automerge, doc));
      try {
        // Back up the pre-compaction file before overwriting (reversible).
        await writeFile(BACKUP_FILE, buffer, { baseDir: BaseDirectory.AppData });
      } catch (e) {
        console.error('Failed to write compaction backup; aborting compaction', e);
        // Fall through to the non-compaction path below using the original doc.
        return finishLoad(Automerge, doc, buffer);
      }
      // save() on the compacted doc both produces the new file contents and
      // resets the incremental baseline so later writes append cleanly.
      const snapshot = timed('save(compacted)', () => Automerge.save(compacted));
      try {
        await writeFile(AUTOMERGE_FILE, snapshot, { baseDir: BaseDirectory.AppData });
      } catch (e) {
        console.error('Failed to write compacted Automerge file:', e);
      }
      console.info(
        `[automerge] compacted ${buffer.length} → ${snapshot.length} bytes`,
      );
      try {
        localStorage.setItem(FORCE_SYNC_OVERWRITE_FLAG, '1');
      } catch (e) {
        console.error('Failed to set force-sync-overwrite flag:', e);
      }
      persistedBuffer = snapshot;
      currentDoc = compacted;
      return currentDoc;
    }

    return finishLoad(Automerge, doc, buffer);
  }

  // MIGRATION: v0.1.8 -> v0.1.9
  let doc = Automerge.init<AppState>();

  // Load old JSON stores
  const okrStore = await load('okr-data.json');
  const pomoStore = await load('pomodoro-data.json');

  const cycles = (await okrStore.get<OKRCycle[]>('cycles')) || [];
  const objectives = (await okrStore.get<Objective[]>('objectives')) || [];
  const keyResults = (await okrStore.get<KeyResult[]>('keyResults')) || [];
  const reviews = (await okrStore.get<WeeklyReview[]>('reviews')) || [];
  const walkthroughState = (await okrStore.get<WalkthroughState>('walkthroughState')) || 'not_seen';

  const rawSettings = (await pomoStore.get<Partial<PomodoroSettings>>('settings')) || {};
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const tasks = (await pomoStore.get<PomodoroTask[]>('tasks')) || [];
  const history = (await pomoStore.get<DailyRecord[]>('history')) || [];
  const timerState = (await pomoStore.get<TimerState | null>('timerState')) || null;

  doc = Automerge.change(doc, 'Migrate v0.1.8 JSON to Automerge', (d) => {
    d.cycles = cycles;
    d.objectives = objectives;
    d.keyResults = keyResults;
    d.reviews = reviews;
    d.walkthroughState = walkthroughState;
    d.settings = settings;
    d.tasks = tasks;
    d.history = history;
    d.timerState = timerState;
    d.habits = [];
  });

  try {
    const binary = Automerge.save(doc);
    await writeFile(AUTOMERGE_FILE, binary, { baseDir: BaseDirectory.AppData });
    persistedBuffer = binary;
  } catch (e) {
    console.error('Failed to write Automerge file during migration:', e);
  }

  currentDoc = doc;
  return doc;
}

/**
 * Finish a non-compacting load: keep the on-disk file as-is (it already
 * represents the loaded state) but reset the in-memory incremental baseline.
 *
 * A bare `load()` leaves the incremental tracker pointing before the last
 * appended chunk, so the next `saveIncremental()` would re-emit it; calling
 * `save()` once (and discarding the bytes) advances the tracker to the current
 * state without a needless disk rewrite.
 */
function finishLoad(
  Automerge: typeof import('@automerge/automerge'),
  doc: AutomergeType.Doc<AppState>,
  buffer: Uint8Array,
): AutomergeType.Doc<AppState> {
  timed('save(reset baseline)', () => Automerge.save(doc));
  persistedBuffer = buffer;
  currentDoc = doc;
  return doc;
}

export async function getAutomergeDoc(): Promise<AutomergeType.Doc<AppState>> {
  if (!currentDoc) {
    return await initAndMigrateData();
  }
  return currentDoc;
}

type UpdateTask = () => Promise<void>;
const updateQueue: UpdateTask[] = [];
let isUpdating = false;
const flushResolvers: Array<() => void> = [];

function drainFlushResolvers() {
  const resolvers = [...flushResolvers];
  flushResolvers.length = 0;
  for (const resolve of resolvers) {
    resolve();
  }
}

async function processQueue() {
  if (isUpdating) return;
  isUpdating = true;
  while (updateQueue.length > 0) {
    const task = updateQueue.shift();
    if (task) {
      try {
        await task();
      } catch (e) {
        console.error('Error processing automerge update:', e);
      }
    }
  }
  isUpdating = false;
  drainFlushResolvers();
}

let requiresFullSave = false;

// Test-only (see getQueueInfoForTesting): the next N updates are refused before they touch the
// doc, like a failure that happens before anything was applied. They still settle (rule 2).
let refuseNextUpdatesForTesting = 0;

// Append an incremental chunk (the new changes since the last save) to the
// persisted file. Returns the chunk, or null if there were no new changes.
async function appendIncremental(
  Automerge: typeof import('@automerge/automerge'),
  doc: AutomergeType.Doc<AppState>,
): Promise<Uint8Array | null> {
  if (requiresFullSave || !persistedBuffer) {
    const snapshot = timed('save(full-heal)', () => Automerge.save(doc));
    try {
      await writeFile(AUTOMERGE_FILE, snapshot, { baseDir: BaseDirectory.AppData });
      persistedBuffer = snapshot;
      requiresFullSave = false;
      return snapshot;
    } catch (e) {
      console.error('Failed to write full Automerge snapshot to file:', e);
      requiresFullSave = true;
      throw e;
    }
  }

  const inc = timed('saveIncremental', () => Automerge.saveIncremental(doc));
  if (inc.length === 0) return null;
  const base = persistedBuffer ?? new Uint8Array();
  const next = concatBytes(base, inc);
  try {
    await writeFile(AUTOMERGE_FILE, next, { baseDir: BaseDirectory.AppData });
    persistedBuffer = next;
  } catch (e) {
    console.error('Failed to append Automerge changes to file:', e);
    requiresFullSave = true;
    throw e;
  }
  return inc;
}

export async function flushAutomergeQueue(timeoutMs = 5000): Promise<boolean> {
  if (!isUpdating && updateQueue.length === 0) {
    return true;
  }

  return new Promise<boolean>((resolve) => {
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let resolved = false;

    const cleanup = () => {
      resolved = true;
      if (timerId) clearTimeout(timerId);
      const idx = flushResolvers.indexOf(onFlush);
      if (idx !== -1) {
        flushResolvers.splice(idx, 1);
      }
    };

    const onFlush = () => {
      if (resolved) return;
      cleanup();
      resolve(true);
    };

    flushResolvers.push(onFlush);

    timerId = setTimeout(() => {
      if (resolved) return;
      cleanup();
      console.warn('flushAutomergeQueue timed out after', timeoutMs, 'ms');
      resolve(false);
    }, timeoutMs);
  });
}

/**
 * ⚠️ FOR TESTING ONLY — never call in production code.
 * Directly mutating `isUpdating` can permanently break the update queue.
 */
export function getQueueInfoForTesting() {
  if (!import.meta.env.DEV) {
    throw new Error('getQueueInfoForTesting is only available in development/testing mode.');
  }
  return {
    getIsUpdating: () => isUpdating,
    setIsUpdating: (val: boolean) => {
      isUpdating = val;
      if (!isUpdating) {
        if (updateQueue.length === 0) {
          drainFlushResolvers();
        } else {
          processQueue();
        }
      }
    },
    getQueueLength: () => updateQueue.length,
    /** The next `count` updates reject without applying their change. */
    refuseNextUpdates: (count: number) => {
      refuseNextUpdatesForTesting = count;
    },
  };
}

export class BridgeDeadlineError extends Error {
  constructor(message = 'Bridge request deadline expired before Automerge mutation') {
    super(message);
    this.name = 'BridgeDeadlineError';
  }
}

export class BridgeDiskPersistError extends Error {
  readonly causeErr: unknown;

  constructor(causeErr: unknown) {
    const reason = causeErr instanceof Error ? causeErr.message : String(causeErr);
    super(`Mutation applied in memory, but failed to persist to disk: ${reason}`);
    this.name = 'BridgeDiskPersistError';
    this.causeErr = causeErr;
  }
}

export function getAutomergeQueueStatus(): { isUpdating: boolean; queueLength: number } {
  return { isUpdating, queueLength: updateQueue.length };
}

export function updateAutomergeDoc(
  message: string,
  callback: (state: AppState, before: Readonly<AppState>) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    updateQueue.push(async () => {
      try {
        if (import.meta.env.DEV && refuseNextUpdatesForTesting > 0) {
          refuseNextUpdatesForTesting -= 1;
          throw new Error('Update refused for testing');
        }
        const Automerge = await getAutomerge();
        const doc = await getAutomergeDoc();
        const next = Automerge.change(doc, message, (d) => callback(d, doc));
        currentDoc = next;
        await appendIncremental(Automerge, next);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    processQueue();
  });
}

/**
 * Deadline-aware variant of `updateAutomergeDoc` for the local MCP write bridge:
 * aborts cleanly BEFORE `Automerge.change` if `deadlineEpochMs` has elapsed while
 * queued behind sync/compaction, eliminating split-brain late writes.
 */
export function updateAutomergeDocWithDeadline(
  message: string,
  callback: (state: AppState, before: Readonly<AppState>) => void,
  deadlineEpochMs?: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    updateQueue.push(async () => {
      try {
        if (deadlineEpochMs !== undefined && Date.now() > deadlineEpochMs) {
          throw new BridgeDeadlineError();
        }
        if (import.meta.env.DEV && refuseNextUpdatesForTesting > 0) {
          refuseNextUpdatesForTesting -= 1;
          throw new Error('Update refused for testing');
        }
        const Automerge = await getAutomerge();
        const doc = await getAutomergeDoc();
        if (deadlineEpochMs !== undefined && Date.now() > deadlineEpochMs) {
          throw new BridgeDeadlineError();
        }
        const next = Automerge.change(doc, message, (d) => callback(d, doc));
        currentDoc = next;
        try {
          await appendIncremental(Automerge, next);
        } catch (persistErr) {
          throw new BridgeDiskPersistError(persistErr);
        }
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    processQueue();
  });
}

export async function getAutomergeBinary(): Promise<Uint8Array> {
  await getAutomergeDoc();
  // persistedBuffer is a complete, loadable byte stream (snapshot + appended
  // incrementals) and always mirrors currentDoc — return it directly instead
  // of re-running an O(doc) save().
  if (persistedBuffer) return persistedBuffer;
  if (!currentDoc) {
    throw new Error('currentDoc is null despite persistedBuffer being set');
  }
  const Automerge = await getAutomerge();
  return Automerge.save(currentDoc);
}

export function mergeExternalBinary(remoteBinary: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    updateQueue.push(async () => {
      try {
        // Yield before the synchronous WASM load/merge so a pending UI event
        // (e.g. Start/Pause click) is processed first instead of freezing.
        await yieldToIdle();
        const Automerge = await getAutomerge();
        const localDoc = await getAutomergeDoc();
        if (!remoteBinary || remoteBinary.length === 0) {
          throw new Error('Remote binary is empty');
        }
        let remoteDoc: AutomergeType.Doc<AppState>;
        try {
          remoteDoc = timed('load(remote)', () => Automerge.load<AppState>(remoteBinary));
        } catch (loadErr) {
          console.error('Failed to load remote Automerge binary:', loadErr);
          throw new Error('The remote sync file is corrupted or invalid. You can overwrite the cloud file with your local data to resolve this.');
        }

        // Back up local state before overwriting with merged doc
        if (persistedBuffer && persistedBuffer.length > 0) {
          try {
            await writeFile(BACKUP_FILE, persistedBuffer, { baseDir: BaseDirectory.AppData });
          } catch (backupErr) {
            console.warn('Failed to write pre-merge backup:', backupErr);
          }
        }

        // A remote that shares no history with this doc (a new device's first
        // sync, or a remote another device rebuilt by compaction) must not go
        // through a plain merge: every root key would be a conflict with an
        // unpredictable winner, and the loser's whole list becomes invisible
        // (rule 6). Adopt the remote and add the local items to it instead.
        const related = timed('sharesHistory', () => sharesHistory(Automerge, localDoc, remoteDoc));
        let merged: AutomergeType.Doc<AppState>;
        if (related) {
          merged = Automerge.merge(localDoc, remoteDoc);
        } else {
          console.warn('[automerge] remote shares no history with this device: adopting it and adding the local items to it');
          if (persistedBuffer && persistedBuffer.length > 0) {
            try {
              await writeFile(PRE_FOLD_FILE, persistedBuffer, { baseDir: BaseDirectory.AppData });
            } catch (backupErr) {
              console.warn('Failed to write pre-fold backup:', backupErr);
            }
          }
          try {
            merged = timed('fold(local into remote)', () => foldLocalIntoRemote(Automerge, localDoc, remoteDoc));
          } catch (foldErr) {
            // Fail closed. Nothing has changed yet (currentDoc and persistedBuffer are set
            // below), and a plain merge would lose a whole list, so the sync stops here.
            console.error('Failed to add the local data to the remote doc:', foldErr);
            const reason = foldErr instanceof Error ? foldErr.message : String(foldErr);
            throw new Error(`Could not combine the cloud data with this device's data, so nothing was changed. (${reason})`);
          }
        }
        currentDoc = merged;
        // Persist as ONE full snapshot, not appended incremental chunks: a
        // merge can pull in a large foreign history (e.g. a remote written
        // before a local compaction), and a file made of hundreds of appended
        // change chunks can exhaust WASM memory on one-shot load even though
        // each chunk applies fine individually. save() emits a single loadable
        // document chunk and resets the incremental baseline for later appends.
        const snapshot = timed('save(merged)', () => Automerge.save(merged));
        persistedBuffer = snapshot;
        try {
          await writeFile(AUTOMERGE_FILE, snapshot, { baseDir: BaseDirectory.AppData });
        } catch (e) {
          console.error('Failed to write merged Automerge file:', e);
        }
        resolve(snapshot);
      } catch (e) {
        reject(e);
      }
    });
    processQueue();
  });
}

if (import.meta.env.DEV) {
  window.__fsTestAdapter = { readFile, writeFile };
}
