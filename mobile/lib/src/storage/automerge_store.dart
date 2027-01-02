import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_rust_bridge/flutter_rust_bridge_for_generated.dart';
import 'package:myokr_mobile/src/rust/api/automerge_ops.dart';
import 'package:path_provider/path_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

const String kAutomergeFileName = 'myokr-data.automerge';
const String kAutomergeBackupFileName = 'myokr-data.automerge.bak';
const String kAutomergePreFoldFileName = 'myokr-data.automerge.pre-fold.bak';
const String kAutomergeCorruptFileName = 'myokr-data.automerge.corrupt';
const String kForceSyncOverwritePrefKey = 'myokr_force_sync_overwrite';
const int kDefaultCompactionThresholdBytes = 2 * 1024 * 1024; // 2 MB

/// Structured exception parsed from Rust `Err("[CODE] message")` responses.
/// [CrdtWriteException.code] for a change that is in the document but whose file
/// write failed: a later write puts it on disk.
const String kNotPersisted = 'NOT_PERSISTED';

class CrdtWriteException implements Exception {
  final String code;
  final String message;

  const CrdtWriteException(this.code, this.message);

  static final RegExp _codePattern = RegExp(r'\[([A-Z0-9_]+)\]\s*(.+)', dotAll: true);

  factory CrdtWriteException.fromError(Object error) {
    if (error is CrdtWriteException) return error;
    final raw = error is AnyhowException ? error.message : error.toString();
    final match = _codePattern.firstMatch(raw);
    if (match != null) {
      return CrdtWriteException(match.group(1)!, match.group(2)!.trim());
    }
    return CrdtWriteException('CRDT_ERROR', raw);
  }

  @override
  String toString() => 'CrdtWriteException($code): $message';
}

/// Serialized, durable, injectable Automerge CRDT store (Persistence Rules 1–11).
///
/// Owns a single opaque Rust [AutomergeDocHandle], a serial FIFO [_writeQueue],
/// an in-memory [_persistedBuffer] mirror of `myokr-data.automerge`, atomic
/// `.tmp -> rename` disk writes, 6-step chunk-framed corruption recovery,
/// 2 MB compaction, and Rule-6 foreign-history merge folding.
class AutomergeStore {
  final Directory? testDirectory;
  final int compactionThresholdBytes;
  final Duration retryDelay;
  final Future<void> Function()? _onCompactedSetFlag;
  final Future<void> Function()? _onCompactedClearFlag;
  final Future<void> Function(File file, Uint8List bytes)? _atomicWriter;
  final Future<AutomergeDocHandle> Function(Uint8List bytes)? _loadBytesOverride;

  Future<Directory>? _cachedDirectory;
  Future<void>? _initFuture;
  AutomergeDocHandle? _handle;
  Uint8List? _persistedBuffer;
  bool _hasPersistedDoc = false;
  bool _requiresFullSave = false;
  bool _disposed = false;
  int _compactionGeneration = 0;
  bool _rollbackLeftStaleFlag = false;

  final Queue<Future<void> Function()> _queue = Queue<Future<void> Function()>();
  bool _isProcessingQueue = false;
  final List<Completer<void>> _drainWaiters = <Completer<void>>[];

  AutomergeStore({
    this.testDirectory,
    this.compactionThresholdBytes = kDefaultCompactionThresholdBytes,
    this.retryDelay = const Duration(milliseconds: 250),
    Future<void> Function()? onCompactedSetFlag,
    Future<void> Function()? onCompactedClearFlag,
    Future<void> Function(File file, Uint8List bytes)? atomicWriter,
    Future<AutomergeDocHandle> Function(Uint8List bytes)? loadBytesOverride,
  })  : _onCompactedSetFlag = onCompactedSetFlag,
        _onCompactedClearFlag = onCompactedClearFlag,
        _atomicWriter = atomicWriter,
        _loadBytesOverride = loadBytesOverride;

  /// True once `myokr-data.automerge` has been loaded from disk or persisted
  /// at least once (distinguishes fresh installs from devices with history).
  bool get hasPersistedDoc => _hasPersistedDoc;

  /// Exposed for diagnostics/tests only.
  bool get requiresFullSave => _requiresFullSave;

  /// Monotonically incremented each time [_compactOnLoad] commits a compacted
  /// document, allowing callers to enforce at-most-once overwrite semantics
  /// even if clearing the preference key fails in-process.
  int get compactionGeneration => _compactionGeneration;

  /// True when a failed compaction write rolled back and clearing the
  /// force-sync-overwrite preference also failed in this process.
  bool get rollbackLeftStaleFlag => _rollbackLeftStaleFlag;

  /// Clears [rollbackLeftStaleFlag] once a subsequent sync confirms that
  /// `kForceSyncOverwritePrefKey` has been durably removed from disk.
  void clearRollbackStaleFlag() {
    _rollbackLeftStaleFlag = false;
  }

  Future<Directory> _resolveDirectory() {
    if (testDirectory != null) return Future<Directory>.value(testDirectory!);
    final existing = _cachedDirectory;
    if (existing != null) return existing;
    final future = getApplicationDocumentsDirectory().catchError((Object e) {
      _cachedDirectory = null;
      throw e;
    });
    _cachedDirectory = future;
    return future;
  }

  Future<File> _file(String name) async {
    final dir = await _resolveDirectory();
    return File('${dir.path}/$name');
  }

  Future<void> _writeAtomic(File target, Uint8List bytes) async {
    if (_atomicWriter != null) {
      await _atomicWriter(target, bytes);
      return;
    }
    if (!await target.parent.exists()) {
      await target.parent.create(recursive: true);
    }
    final tmp = File('${target.path}.tmp');
    try {
      await tmp.writeAsBytes(bytes, flush: true);
      await tmp.rename(target.path);
    } catch (_) {
      try {
        if (await tmp.exists()) {
          await tmp.delete();
        }
      } catch (_) {}
      rethrow;
    }
  }

  Future<AutomergeDocHandle> _loadBytes(Uint8List bytes) {
    if (_loadBytesOverride != null) {
      return _loadBytesOverride(bytes);
    }
    return AutomergeDocHandle.loadBytes(bytes: bytes);
  }

  Future<bool?> _hasForceOverwriteFlag() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      return prefs.getString(kForceSyncOverwritePrefKey) == '1';
    } catch (_) {
      return null;
    }
  }

  Future<void> _bestEffortReloadPrefs(SharedPreferences? prefs) async {
    if (prefs == null) return;
    try {
      await prefs.reload();
    } catch (reloadErr) {
      debugPrint('myOKR: prefs.reload() failed: $reloadErr');
    }
  }

  Future<bool> _setForceOverwriteFlag() async {
    if (_onCompactedSetFlag != null) {
      await _onCompactedSetFlag();
      return true;
    }
    SharedPreferences? prefs;
    try {
      prefs = await SharedPreferences.getInstance();
      final saved = await prefs.setString(kForceSyncOverwritePrefKey, '1');
      if (!saved) {
        await _bestEffortReloadPrefs(prefs);
      }
      return saved;
    } catch (e) {
      debugPrint('myOKR: failed to set force-sync-overwrite flag: $e');
      await _bestEffortReloadPrefs(prefs);
      return false;
    }
  }

  Future<bool> _clearForceOverwriteFlag() async {
    if (_onCompactedClearFlag != null) {
      await _onCompactedClearFlag();
      return true;
    }
    SharedPreferences? prefs;
    try {
      prefs = await SharedPreferences.getInstance();
      final removed = await prefs.remove(kForceSyncOverwritePrefKey);
      if (!removed) {
        debugPrint(
          'myOKR: SharedPreferences.remove($kForceSyncOverwritePrefKey) returned false',
        );
        await _bestEffortReloadPrefs(prefs);
      }
      return removed;
    } catch (e) {
      debugPrint('myOKR: failed to clear force-sync-overwrite flag: $e');
      await _bestEffortReloadPrefs(prefs);
      return false;
    }
  }

  /// Ensures the in-memory Rust handle is loaded (running 6-step recovery or
  /// 2 MB compaction when applicable). Singleton-guarded and resets on error so
  /// transient I/O failures can be retried.
  Future<void> ensureInitialized() {
    if (_disposed) {
      return Future<void>.error(
        const CrdtWriteException('DISPOSED', 'AutomergeStore has been disposed'),
      );
    }
    if (_handle != null) return Future<void>.value();
    final existing = _initFuture;
    if (existing != null) return existing;

    final future = _doInit().whenComplete(() {
      _initFuture = null;
    });
    _initFuture = future;
    return future;
  }

  Future<void> _doInit() async {
    if (_disposed) {
      throw const CrdtWriteException('DISPOSED', 'AutomergeStore has been disposed');
    }
    if (_handle != null) return;
    final mainFile = await _file(kAutomergeFileName);
    if (_disposed) return;
    if (!await mainFile.exists()) {
      final empty = await AutomergeDocHandle.newEmpty();
      if (_disposed) {
        empty.dispose();
        return;
      }
      _handle = empty;
      _persistedBuffer = null;
      _hasPersistedDoc = false;
      _requiresFullSave = false;
      return;
    }

    final rawBytes = await mainFile.readAsBytes();
    if (_disposed) return;
    Uint8List activeBytes = rawBytes;
    AutomergeDocHandle? loaded;

    try {
      if (rawBytes.isEmpty) {
        throw const CrdtWriteException('EMPTY_BINARY', 'Local Automerge file is empty');
      }
      loaded = await _loadBytes(rawBytes);
    } catch (firstErr) {
      debugPrint(
        'myOKR: Automerge load failed; waiting ${retryDelay.inMilliseconds}ms to retry once: $firstErr',
      );
      // Step 1: wait 250 ms, re-read file, retry load once.
      await Future<void>.delayed(retryDelay);
      if (_disposed) return;
      final retryBytes = await mainFile.exists() ? await mainFile.readAsBytes() : Uint8List(0);
      if (_disposed) return;
      try {
        if (retryBytes.isEmpty) {
          throw const CrdtWriteException('EMPTY_BINARY', 'Local Automerge file is empty on retry');
        }
        loaded = await _loadBytes(retryBytes);
        // Critical: keep the settled retry bytes, not the failed first read!
        activeBytes = retryBytes;
      } catch (retryErr) {
        debugPrint('myOKR: Automerge retry failed; starting 6-step recovery: $retryErr');
        await _recoverCorruptMainFile(
          mainFile: mainFile,
          stashBytes: retryBytes.isNotEmpty ? retryBytes : rawBytes,
        );
        return;
      }
    }

    if (_disposed) {
      loaded.dispose();
      return;
    }

    // Check 2 MB compaction threshold on verified loaded doc.
    if (activeBytes.length > compactionThresholdBytes) {
      await _compactOnLoad(
        mainFile: mainFile,
        loadedHandle: loaded,
        preCompactBytes: activeBytes,
      );
      return;
    }

    _handle = loaded;
    _persistedBuffer = activeBytes;
    _hasPersistedDoc = true;
    _requiresFullSave = false;
  }

  Future<void> _recoverCorruptMainFile({
    required File mainFile,
    required Uint8List stashBytes,
  }) async {
    if (_disposed) return;
    // Step 2: stash raw bytes to .corrupt; ABORT if stash fails (Rule 5).
    final corruptFile = await _file(kAutomergeCorruptFileName);
    try {
      await _writeAtomic(corruptFile, stashBytes);
    } catch (stashErr) {
      throw CrdtWriteException(
        'CORRUPT_STASH_FAILED',
        'Fatal: could not preserve unloadable data file: $stashErr',
      );
    }

    // Step 3: parse chunk headers & apply valid chunks via load_incremental.
    AutomergeDocHandle? recovered;
    if (stashBytes.isNotEmpty) {
      try {
        final chunkOut = await AutomergeDocHandle.recoverChunks(bytes: stashBytes);
        if (chunkOut.chunksRecovered > 0 && chunkOut.appliedChanges > BigInt.zero) {
          recovered = chunkOut.handle;
          debugPrint(
            'myOKR: recovered ${chunkOut.chunksRecovered} chunks (${chunkOut.appliedChanges} changes, skipped ${chunkOut.chunksSkipped})',
          );
        } else {
          chunkOut.handle.dispose();
        }
      } catch (e) {
        debugPrint('myOKR: chunk recovery errored: $e');
      }
    }

    // Step 4: if 0 chunks/changes survived, load .bak.
    if (recovered == null) {
      final bakFile = await _file(kAutomergeBackupFileName);
      if (await bakFile.exists()) {
        try {
          final bakBytes = await bakFile.readAsBytes();
          if (bakBytes.isNotEmpty) {
            recovered = await AutomergeDocHandle.loadBytes(bytes: bakBytes);
            debugPrint('myOKR: recovered document from .bak');
          }
        } catch (bakErr) {
          debugPrint('myOKR: .bak load failed: $bakErr');
        }
      }
    }

    // Step 5: last resort — fresh empty doc.
    recovered ??= await AutomergeDocHandle.newEmpty();

    if (_disposed) {
      recovered.dispose();
      return;
    }

    // Step 6: write recovered doc as ONE atomic full save() snapshot.
    // On ANY failure, dispose `recovered` and leave `_handle == null` so the
    // store never enters a split-brain state over a corrupt disk file (Rule 5).
    try {
      final snapshot = await recovered.saveFull();
      await _writeAtomic(mainFile, snapshot);
      await recovered.commitSavedHeads();
      if (_disposed) {
        recovered.dispose();
        return;
      }
      _handle = recovered;
      _persistedBuffer = snapshot;
      _hasPersistedDoc = true;
      _requiresFullSave = false;
    } catch (_) {
      recovered.dispose();
      rethrow;
    }
  }

  Future<void> _compactOnLoad({
    required File mainFile,
    required AutomergeDocHandle loadedHandle,
    required Uint8List preCompactBytes,
  }) async {
    final bakFile = await _file(kAutomergeBackupFileName);
    try {
      await _writeAtomic(bakFile, preCompactBytes);
    } catch (e) {
      debugPrint('myOKR: compaction .bak write failed; aborting compaction: $e');
      _handle = loadedHandle;
      _persistedBuffer = preCompactBytes;
      _hasPersistedDoc = true;
      _requiresFullSave = false;
      return;
    }

    final CompactCandidate candidate;
    try {
      candidate = await loadedHandle.compact();
    } catch (e) {
      debugPrint('myOKR: compaction rebuild failed; keeping loaded doc: $e');
      _handle = loadedHandle;
      _persistedBuffer = preCompactBytes;
      _hasPersistedDoc = true;
      _requiresFullSave = false;
      return;
    }

    // Record whether flag was already set from a prior compaction so a failed
    // write never clobbers a pre-existing (or unreadable) '1' flag.
    final bool? hadExistingFlag =
        _onCompactedSetFlag == null ? await _hasForceOverwriteFlag() : false;

    // Set force-overwrite flag BEFORE writing compacted main file (Rule 6).
    // If setting the flag fails, abort compaction so we never strand a
    // history-less doc without the flag.
    final flagSet = await _setForceOverwriteFlag();
    if (!flagSet) {
      debugPrint('myOKR: could not persist force-sync-overwrite flag; aborting compaction');
      if (hadExistingFlag == false) {
        final cleared = await _clearForceOverwriteFlag();
        if (!cleared) {
          _rollbackLeftStaleFlag = true;
        }
      } else {
        _rollbackLeftStaleFlag = true;
      }
      candidate.handle.dispose();
      _handle = loadedHandle;
      _persistedBuffer = preCompactBytes;
      _hasPersistedDoc = true;
      _requiresFullSave = false;
      return;
    }

    try {
      await _writeAtomic(mainFile, candidate.fullSnapshot);
    } catch (e) {
      debugPrint('myOKR: compacted main file write failed; reverting to loaded doc: $e');
      if (hadExistingFlag == false) {
        final cleared = await _clearForceOverwriteFlag();
        if (!cleared) {
          _rollbackLeftStaleFlag = true;
          debugPrint(
            'myOKR: rollback could not clear force-sync-overwrite flag; next sync will verify remote history before overwriting',
          );
        }
      } else {
        _rollbackLeftStaleFlag = true;
      }
      candidate.handle.dispose();
      _handle = loadedHandle;
      _persistedBuffer = preCompactBytes;
      _hasPersistedDoc = true;
      _requiresFullSave = false;
      return;
    }

    loadedHandle.dispose();
    if (_disposed) {
      candidate.handle.dispose();
      return;
    }
    _handle = candidate.handle;
    _persistedBuffer = candidate.fullSnapshot;
    _hasPersistedDoc = true;
    _requiresFullSave = false;
    _rollbackLeftStaleFlag = false;
    _compactionGeneration++;
    debugPrint(
      'myOKR: compacted ${preCompactBytes.length} -> ${candidate.fullSnapshot.length} bytes',
    );
  }

  // ===== Serial FIFO Queue (Rules 1, 2, 10) =====

  Future<T> _enqueue<T>(Future<T> Function() task) {
    final completer = Completer<T>();
    _queue.add(() async {
      try {
        final result = await task();
        completer.complete(result);
      } catch (e, st) {
        completer.completeError(e, st);
      }
    });
    _pumpQueue();
    return completer.future;
  }

  void _pumpQueue() {
    if (_isProcessingQueue) return;
    _isProcessingQueue = true;
    unawaited(_drainLoop());
  }

  Future<void> _drainLoop() async {
    try {
      while (_queue.isNotEmpty) {
        final next = _queue.removeFirst();
        try {
          await next();
        } catch (e) {
          debugPrint('myOKR: queue task error: $e');
        }
      }
    } finally {
      _isProcessingQueue = false;
      if (_queue.isNotEmpty) {
        _pumpQueue();
      } else {
        final waiters = List<Completer<void>>.from(_drainWaiters);
        _drainWaiters.clear();
        for (final w in waiters) {
          if (!w.isCompleted) w.complete();
        }
      }
    }
  }

  /// Waits for any in-flight initialization, queued mutations/syncs, and any
  /// pending self-heal full save to settle, bounded by each caller's [timeout].
  /// O(1) immediate `true` without touching FFI when idle.
  Future<bool> flushQueue({Duration timeout = const Duration(seconds: 5)}) async {
    if (_initFuture == null &&
        !_isProcessingQueue &&
        _queue.isEmpty &&
        !_requiresFullSave) {
      return true;
    }
    if (_requiresFullSave && !_disposed && _handle != null) {
      // Enqueue a best-effort self-heal write so backgrounding heals prior I/O errors.
      unawaited(
        _enqueue<void>(() async {
          if (_disposed || _handle == null || !_requiresFullSave) return;
          await _persistAfterLocalEdit(_handle!);
        }).catchError((Object e) {
          debugPrint('myOKR: self-heal during flushQueue failed: $e');
        }),
      );
    }

    final deadline = DateTime.now().add(timeout);
    while (_initFuture != null || _isProcessingQueue || _queue.isNotEmpty) {
      final remaining = deadline.difference(DateTime.now());
      if (remaining <= Duration.zero) {
        debugPrint('myOKR: flushQueue timed out after ${timeout.inMilliseconds}ms');
        return false;
      }

      final init = _initFuture;
      if (init != null) {
        try {
          await init.catchError((_) {}).timeout(remaining);
        } on TimeoutException {
          debugPrint('myOKR: flushQueue timed out awaiting init');
          return false;
        }
        continue;
      }

      if (_isProcessingQueue || _queue.isNotEmpty) {
        final waiter = Completer<void>();
        _drainWaiters.add(waiter);
        try {
          await waiter.future.timeout(remaining);
        } on TimeoutException {
          _drainWaiters.remove(waiter);
          debugPrint('myOKR: flushQueue timed out after ${timeout.inMilliseconds}ms');
          return false;
        }
      }
    }
    return true;
  }

  /// Deterministically disposes the opaque Rust handle after any in-flight init
  /// and queued tasks drain.
  Future<void> dispose() async {
    _disposed = true;
    if (_handle == null && _initFuture == null && !_isProcessingQueue && _queue.isEmpty) {
      return;
    }
    await _enqueue<void>(() async {
      final init = _initFuture;
      if (init != null) {
        await init.catchError((_) {});
      }
      final h = _handle;
      _handle = null;
      h?.dispose();
    });
  }

  Future<void> _reloadHandleOnPoison() async {
    final old = _handle;
    _handle = null;
    old?.dispose();
    try {
      if (_persistedBuffer != null && _persistedBuffer!.isNotEmpty) {
        _handle = await AutomergeDocHandle.loadBytes(bytes: _persistedBuffer!);
      } else {
        await ensureInitialized();
      }
    } catch (e) {
      debugPrint('myOKR: failed to reload after lock poison: $e');
    }
  }

  Future<T> _mutate<T>(Future<T> Function(AutomergeDocHandle handle) action) {
    return _enqueue<T>(() async {
      await ensureInitialized();
      final handle = _handle!;
      try {
        final result = await action(handle);
        try {
          await _persistAfterLocalEdit(handle);
        } catch (e) {
          final cause = CrdtWriteException.fromError(e);
          if (cause.code == 'HANDLE_POISONED') rethrow;
          throw CrdtWriteException(kNotPersisted, cause.message);
        }
        return result;
      } catch (e) {
        final mapped = CrdtWriteException.fromError(e);
        if (mapped.code == 'HANDLE_POISONED') {
          await _reloadHandleOnPoison();
        }
        throw mapped;
      }
    });
  }

  Future<void> _persistAfterLocalEdit(AutomergeDocHandle handle) async {
    // Critical: 0-op transactions must never touch disk or flip _hasPersistedDoc!
    if (!await handle.hasUnsavedChanges() && !_requiresFullSave) {
      return;
    }
    final mainFile = await _file(kAutomergeFileName);
    if (!_hasPersistedDoc || _requiresFullSave || _persistedBuffer == null) {
      final snapshot = await handle.saveFull();
      try {
        await _writeAtomic(mainFile, snapshot);
        await handle.commitSavedHeads();
        _persistedBuffer = snapshot;
        _hasPersistedDoc = true;
        _requiresFullSave = false;
      } catch (_) {
        _requiresFullSave = true;
        rethrow;
      }
      return;
    }

    final inc = await handle.saveIncremental();
    if (inc.isEmpty) return;
    final next = _concatBytes(_persistedBuffer!, inc);
    try {
      await _writeAtomic(mainFile, next);
      await handle.commitSavedHeads();
      _persistedBuffer = next;
    } catch (_) {
      _requiresFullSave = true;
      rethrow;
    }
  }

  static Uint8List _concatBytes(Uint8List prefix, Uint8List suffix) {
    final out = Uint8List(prefix.length + suffix.length);
    out.setRange(0, prefix.length, prefix);
    out.setRange(prefix.length, out.length, suffix);
    return out;
  }

  // ===== Linearized Reads & Sync Entrypoints =====

  Future<Map<String, dynamic>> readAllState() {
    return _enqueue<Map<String, dynamic>>(() async {
      await ensureInitialized();
      final jsonStr = await _handle!.readAllState();
      final decoded = jsonDecode(jsonStr);
      if (decoded is Map) {
        return Map<String, dynamic>.from(decoded);
      }
      return <String, dynamic>{};
    });
  }

  Future<dynamic> getProperty(String key) {
    return _enqueue<dynamic>(() async {
      await ensureInitialized();
      final jsonStr = await _handle!.getProperty(key: key);
      if (jsonStr == 'null') return null;
      return jsonDecode(jsonStr);
    });
  }

  /// Compatibility / hostile-test helper writing a root property via Rust `ObjType::Text`.
  Future<void> setRootProperty(String key, Object? value) {
    return _mutate<void>(
      (h) => h.setRootProperty(key: key, valueJson: jsonEncode(value)),
    );
  }

  /// Returns the persisted binary for Dropbox sync (guaranteed after init/compaction).
  /// Returns an empty `Uint8List(0)` on fresh installs (`!hasPersistedDoc && !unsaved && !_requiresFullSave`)
  /// without touching disk; self-heals via `saveFull()` if `_requiresFullSave` or `unsaved` is set.
  Future<Uint8List> getLocalBinary() {
    return _enqueue<Uint8List>(() async {
      await ensureInitialized();
      final handle = _handle!;
      final unsaved = await handle.hasUnsavedChanges();
      if (!_hasPersistedDoc && !unsaved && !_requiresFullSave) {
        return Uint8List(0);
      }
      if (_requiresFullSave || _persistedBuffer == null || unsaved) {
        final snapshot = await handle.saveFull();
        final mainFile = await _file(kAutomergeFileName);
        try {
          await _writeAtomic(mainFile, snapshot);
          await handle.commitSavedHeads();
          _persistedBuffer = snapshot;
          _hasPersistedDoc = true;
          _requiresFullSave = false;
        } catch (e) {
          _requiresFullSave = true;
          debugPrint('myOKR: self-heal write failed during getLocalBinary: $e');
        }
        return snapshot;
      }
      return _persistedBuffer!;
    });
  }

  /// Checks whether the local Automerge doc shares any change history with
  /// [remoteBinary] (rejecting empty or unparseable remote payloads with
  /// `REMOTE_CORRUPT`). Serialized on the FIFO queue against [_handle].
  Future<bool> sharesHistoryWithRemote(Uint8List remoteBinary) {
    return _enqueue<bool>(() async {
      await ensureInitialized();
      try {
        return await _handle!.sharesHistoryWithRemote(
          remoteBytes: remoteBinary,
        );
      } catch (e) {
        throw CrdtWriteException.fromError(e);
      }
    });
  }

  /// Validates & merges/adopts/folds [remoteBinary] atomically:
  /// - Never mutates [_handle] before atomic disk rename succeeds.
  /// - Never adopts over unsaved local edits (passes `hasLocalData`).
  /// - Writes `.bak` (and `.pre-fold.bak` on fold) using up-to-date local snapshot.
  /// - Persists ONE full snapshot chunk (Rule 4) and disposes old handle after commit.
  Future<Uint8List> mergeExternalBinary(Uint8List remoteBinary) {
    return _enqueue<Uint8List>(() async {
      await ensureInitialized();
      final oldHandle = _handle!;
      final hasUnsaved = await oldHandle.hasUnsavedChanges();
      final hasLocalData = _hasPersistedDoc || _requiresFullSave || hasUnsaved;
      final MergeCandidate candidate;
      try {
        candidate = await oldHandle.prepareRemoteMerge(
          remoteBytes: remoteBinary,
          hasPersistedDoc: hasLocalData,
        );
      } catch (e) {
        throw CrdtWriteException.fromError(e);
      }

      try {
        if (hasLocalData) {
          final backupBytes = (_requiresFullSave || hasUnsaved || _persistedBuffer == null)
              ? await oldHandle.saveFull()
              : _persistedBuffer!;
          if (backupBytes.isNotEmpty) {
            try {
              final bakFile = await _file(kAutomergeBackupFileName);
              await _writeAtomic(bakFile, backupBytes);
            } catch (bakErr) {
              debugPrint('myOKR: pre-merge .bak write failed (non-fatal): $bakErr');
            }

            if (candidate.mode == 'folded') {
              final preFoldFile = await _file(kAutomergePreFoldFileName);
              await _writeAtomic(preFoldFile, backupBytes);
            }
          }
        }

        final mainFile = await _file(kAutomergeFileName);
        await _writeAtomic(mainFile, candidate.fullSnapshot);
      } catch (_) {
        candidate.handle.dispose();
        rethrow;
      }

      // Commit handle swap ONLY after atomic rename succeeded!
      _handle = candidate.handle;
      oldHandle.dispose();
      _persistedBuffer = candidate.fullSnapshot;
      _hasPersistedDoc = true;
      _requiresFullSave = false;
      return candidate.fullSnapshot;
    });
  }

  // ===== Rule-11 In-Place Mutation Surface =====

  Future<bool> appendTask(Map<String, dynamic> task) =>
      _mutate((h) => h.appendTask(taskJson: jsonEncode(task)));

  Future<Map<String, dynamic>> createTaskInPlace(
    Map<String, dynamic> input, {
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.createTaskInPlace(
        inputJson: jsonEncode(input),
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> updateTaskInPlace(
    String taskId,
    Map<String, dynamic> patch, {
    String? expectedUpdatedAt,
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.updateTaskInPlace(
        taskId: taskId,
        patchJson: jsonEncode(patch),
        expectedUpdatedAt: expectedUpdatedAt,
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<bool> applyTasksDiffInPlace(
    String prevTasksJson,
    List<Map<String, dynamic>> nextTasks,
  ) =>
      _mutate(
        (h) => h.applyTasksDiffInPlace(
          prevTasksJson: prevTasksJson,
          nextTasksJson: jsonEncode(nextTasks),
        ),
      );

  Future<bool> toggleTasksCompletionInPlace(
    List<String> taskIds,
    bool completed, {
    String? nowIso,
  }) =>
      _mutate(
        (h) => h.toggleTasksCompletionInPlace(
          taskIds: taskIds,
          completed: completed,
          nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
        ),
      );

  Future<Map<String, dynamic>> deleteTaskInPlace(
    String taskId, {
    bool refuseWithHistory = true,
  }) async {
    final res = await _mutate(
      (h) => h.deleteTaskInPlace(
        taskId: taskId,
        refuseWithHistory: refuseWithHistory,
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> assignTaskKeyResultsInPlace(
    Map<String, String> assignments, {
    String? onlyUnlinkedForCycleId,
    bool strict = false,
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.assignTaskKeyResultsInPlace(
        assignmentsJson: jsonEncode(assignments),
        onlyUnlinkedForCycleId: onlyUnlinkedForCycleId,
        strict: strict,
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> completePomodoroAtomic({
    String? taskId,
    required Map<String, dynamic> session,
    required String dateKey,
    required int focusMinutes,
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.completePomodoroAtomic(
        taskId: taskId,
        sessionJson: jsonEncode(session),
        dateKey: dateKey,
        focusMinutes: focusMinutes,
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<bool> recordSessionInHistory({
    required Map<String, dynamic> session,
    required String dateKey,
    required int focusMinutes,
  }) =>
      _mutate(
        (h) => h.recordSessionInHistory(
          sessionJson: jsonEncode(session),
          dateKey: dateKey,
          focusMinutes: focusMinutes,
        ),
      );

  Future<bool> ensureCyclesExist(List<Map<String, dynamic>> defaults) =>
      _mutate((h) => h.ensureCyclesExist(defaultsJson: jsonEncode(defaults)));

  Future<Map<String, dynamic>> ensureCycleForMonth(
    int month,
    int year, {
    String? requestedId,
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.ensureCycleForMonth(
        month: month,
        year: year,
        requestedId: requestedId,
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> createGoalAtomic(
    Map<String, dynamic> input, {
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.createGoalAtomic(
        inputJson: jsonEncode(input),
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<bool> appendKeyResult(Map<String, dynamic> kr) =>
      _mutate((h) => h.appendKeyResult(krJson: jsonEncode(kr)));

  Future<Map<String, dynamic>> createObjectiveInPlace(
    Map<String, dynamic> input, {
    String? nowIso,
    bool validateParent = true,
  }) async {
    final res = await _mutate(
      (h) => h.createObjectiveInPlace(
        inputJson: jsonEncode(input),
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
        validateParent: validateParent,
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> updateObjectiveInPlace(
    String objectiveId,
    Map<String, dynamic> patch,
  ) async {
    final res = await _mutate(
      (h) => h.updateObjectiveInPlace(
        objectiveId: objectiveId,
        patchJson: jsonEncode(patch),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> deleteObjectiveInPlace(
    String objectiveId, {
    bool cascadeKeyResults = true,
    bool clearTaskLinks = true,
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.deleteObjectiveInPlace(
        objectiveId: objectiveId,
        cascadeKeyResults: cascadeKeyResults,
        clearTaskLinks: clearTaskLinks,
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> createKeyResultInPlace(
    Map<String, dynamic> input, {
    String? nowIso,
    bool validateParent = true,
  }) async {
    final res = await _mutate(
      (h) => h.createKeyResultInPlace(
        inputJson: jsonEncode(input),
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
        validateParent: validateParent,
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> updateKeyResultInPlace(
    String krId,
    Map<String, dynamic> patch, {
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.updateKeyResultInPlace(
        krId: krId,
        patchJson: jsonEncode(patch),
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> deleteKeyResultInPlace(
    String krId, {
    bool clearTaskLinks = true,
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.deleteKeyResultInPlace(
        krId: krId,
        clearTaskLinks: clearTaskLinks,
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> deleteCycleInPlace(
    String cycleId, {
    required String todayIso,
    bool enforceTodayCycleGuard = true,
  }) async {
    final res = await _mutate(
      (h) => h.deleteCycleInPlace(
        cycleId: cycleId,
        todayIso: todayIso,
        enforceTodayCycleGuard: enforceTodayCycleGuard,
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> appendClonedCycleAtomic(
    Map<String, dynamic> built, {
    bool allowEmptyObjectives = false,
  }) async {
    final res = await _mutate(
      (h) => h.appendClonedCycleAtomic(
        builtJson: jsonEncode(built),
        allowEmptyObjectives: allowEmptyObjectives,
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> copyGoalsToMonthAtomic({
    required String sourceCycleId,
    required int targetMonth,
    required int targetYear,
    required String targetCycleId,
    required String idPrefix,
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.copyGoalsToMonthAtomic(
        sourceCycleId: sourceCycleId,
        targetMonth: targetMonth,
        targetYear: targetYear,
        targetCycleId: targetCycleId,
        idPrefix: idPrefix,
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<bool> addHabit(
    Map<String, dynamic> habit, {
    bool refuseUsedId = false,
  }) =>
      _mutate(
        (h) => h.addHabit(
          habitJson: jsonEncode(habit),
          refuseUsedId: refuseUsedId,
        ),
      );

  Future<bool> setHabitTickInPlace(
    String habitId,
    String dateIso,
    bool ticked, {
    String? nowIso,
  }) =>
      _mutate(
        (h) => h.setHabitTickInPlace(
          habitId: habitId,
          dateIso: dateIso,
          ticked: ticked,
          nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
        ),
      );

  Future<bool> setHabitStatus(
    String habitId,
    String status, {
    String? nowIso,
  }) =>
      _mutate(
        (h) => h.setHabitStatus(
          habitId: habitId,
          status: status,
          nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
        ),
      );

  Future<Map<String, dynamic>?> updateHabitInPlace(
    String habitId, {
    String? name,
    String? status,
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.updateHabitInPlace(
        habitId: habitId,
        name: name,
        status: status,
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    if (res == null) return null;
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> deleteHabitAtomic(
    String habitId, {
    required String todayIso,
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.deleteHabitAtomic(
        habitId: habitId,
        todayIso: todayIso,
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<Map<String, dynamic>> mergeReviewDraftInPlace(
    Map<String, dynamic> draft, {
    List<String>? dirtyEntryIds,
    List<String>? dirtyPromptIds,
    List<String>? dirtyDerivedEntryIds,
    bool requireExisting = false,
  }) async {
    final res = await _mutate(
      (h) => h.mergeReviewDraftInPlace(
        draftJson: jsonEncode(draft),
        dirtyEntryIds: dirtyEntryIds,
        dirtyPromptIds: dirtyPromptIds,
        dirtyDerivedEntryIds: dirtyDerivedEntryIds,
        requireExisting: requireExisting,
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<bool> saveCompletedReviewAtomic(
    Map<String, dynamic> review, {
    String? nowIso,
  }) =>
      _mutate(
        (h) => h.saveCompletedReviewAtomic(
          reviewJson: jsonEncode(review),
          nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
        ),
      );

  Future<bool> reopenReviewInPlace(String weekStart) =>
      _mutate((h) => h.reopenReviewInPlace(weekStart: weekStart));

  Future<Map<String, dynamic>> deleteReviewDraftInPlace(String weekStart) async {
    final res = await _mutate(
      (h) => h.deleteReviewDraftInPlace(weekStart: weekStart),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<bool> deleteReviewByIdInPlace(String reviewId, {String? nowIso}) =>
      _mutate(
        (h) => h.deleteReviewByIdInPlace(
          reviewId: reviewId,
          nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
        ),
      );

  Future<bool> applyReviewRepairsInPlace(
    List<Map<String, dynamic>> repairedReviews, {
    String? nowIso,
  }) =>
      _mutate(
        (h) => h.applyReviewRepairsInPlace(
          repairedReviewsJson: jsonEncode(repairedReviews),
          nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
        ),
      );

  Future<Map<String, dynamic>> syncKeyResultsFromReviewsInPlace({
    String? nowIso,
  }) async {
    final res = await _mutate(
      (h) => h.syncKeyResultsFromReviewsInPlace(
        nowIso: nowIso ?? DateTime.now().toUtc().toIso8601String(),
      ),
    );
    return Map<String, dynamic>.from(jsonDecode(res) as Map);
  }

  Future<bool> patchSettingsFields(Map<String, dynamic> patch) =>
      _mutate((h) => h.patchSettingsFields(patchJson: jsonEncode(patch)));

  Future<bool> setWalkthroughState(String state) =>
      _mutate((h) => h.setWalkthroughState(stateVal: state));

  Future<bool> replaceAllDataAtomic(
    Map<String, dynamic> payload, {
    required bool clearMissing,
  }) =>
      _mutate(
        (h) => h.replaceAllDataAtomic(
          payloadJson: jsonEncode(payload),
          clearMissing: clearMissing,
        ),
      );
}
