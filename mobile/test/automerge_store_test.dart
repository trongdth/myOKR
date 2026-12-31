import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/rust/api/automerge_ops.dart';
import 'package:myokr_mobile/src/storage/automerge_store.dart';

import 'helpers/ffi_test_helper.dart';

void main() {
  setUpAll(() async {
    await initRustLibForTest();
  });

  Future<Directory> makeTempDir(String prefix) async {
    final dir = await Directory.systemTemp.createTemp(prefix);
    addTearDown(() async {
      if (await dir.exists()) {
        await dir.delete(recursive: true);
      }
    });
    return dir;
  }

  test('fresh install writes zero bytes to disk and flushQueue is O(1) idle no-op',
      () async {
    final dir = await makeTempDir('store_fresh_');
    final store = AutomergeStore(testDirectory: dir);
    addTearDown(store.dispose);

    // O(1) idle flush before initialization must not create files or touch FFI.
    expect(await store.flushQueue(), isTrue);
    final mainFile = File('${dir.path}/$kAutomergeFileName');
    expect(await mainFile.exists(), isFalse);

    // Reads & getLocalBinary on fresh install leave disk untouched.
    final state = await store.readAllState();
    expect(state, isEmpty);
    expect(store.hasPersistedDoc, isFalse);
    expect(await store.getLocalBinary(), isEmpty);
    expect(await mainFile.exists(), isFalse);

    // 0-op mutation (patching empty settings) must not flip hasPersistedDoc.
    final changed = await store.patchSettingsFields(const <String, dynamic>{});
    expect(changed, isFalse);
    expect(store.hasPersistedDoc, isFalse);
    expect(await mainFile.exists(), isFalse);
  });

  test('serial FIFO queue persists incremental chunks and survives reload',
      () async {
    final dir = await makeTempDir('store_fifo_');
    final store = AutomergeStore(testDirectory: dir);

    // Enqueue multiple mutations concurrently; FIFO queue must serialize all.
    await Future.wait([
      store.patchSettingsFields({'focusDuration': 30}),
      store.appendTask({
        'id': 't1',
        'title': 'First task',
        'estimatedPomodoros': 2,
        'completedPomodoros': 0,
        'isCompleted': false,
      }),
      store.appendTask({
        'id': 't2',
        'title': 'Second task',
        'estimatedPomodoros': 3,
        'completedPomodoros': 0,
        'isCompleted': false,
      }),
      store.setWalkthroughState('seen'),
    ]);

    expect(await store.flushQueue(), isTrue);
    expect(store.hasPersistedDoc, isTrue);

    final mainFile = File('${dir.path}/$kAutomergeFileName');
    expect(await mainFile.exists(), isTrue);
    final sizeAfterFirstBatch = await mainFile.length();
    expect(sizeAfterFirstBatch, greaterThan(0));

    // A second edit appends an incremental chunk (`save_after`).
    await store.patchSettingsFields({'shortBreakDuration': 7});
    final sizeAfterInc = await mainFile.length();
    expect(sizeAfterInc, greaterThan(sizeAfterFirstBatch));
    await store.dispose();

    // Reload in a brand-new store instance and verify all edits persisted.
    final reloaded = AutomergeStore(testDirectory: dir);
    addTearDown(reloaded.dispose);
    final all = await reloaded.readAllState();
    expect((all['settings'] as Map)['focusDuration'], 30);
    expect((all['settings'] as Map)['shortBreakDuration'], 7);
    expect((all['tasks'] as List).length, 2);
    expect(all['walkthroughState'], 'seen');
  });

  test('failed disk write sets requiresFullSave and self-heals on next edit or getLocalBinary',
      () async {
    final dir = await makeTempDir('store_selfheal_');
    var failWrites = false;
    final store = AutomergeStore(
      testDirectory: dir,
      atomicWriter: (file, bytes) async {
        if (failWrites) throw const FileSystemException('simulated ENOSPC');
        await file.writeAsBytes(bytes, flush: true);
      },
    );
    addTearDown(store.dispose);

    await store.patchSettingsFields({'focusDuration': 25});
    expect(store.requiresFullSave, isFalse);

    failWrites = true;
    await expectLater(
      store.patchSettingsFields({'focusDuration': 40}),
      throwsA(isA<CrdtWriteException>()),
    );
    expect(store.requiresFullSave, isTrue);

    // Disk recovers -> getLocalBinary self-heals with a full snapshot.
    failWrites = false;
    final healed = await store.getLocalBinary();
    expect(healed, isNotEmpty);
    expect(store.requiresFullSave, isFalse);

    // Reopen from disk and confirm the in-memory edit was healed to disk.
    final verify = AutomergeStore(testDirectory: dir);
    addTearDown(verify.dispose);
    expect(((await verify.readAllState())['settings'] as Map)['focusDuration'], 40);
  });

  test('mergeExternalBinary adopts on fresh install, merges shared history, and folds disjoint history with .pre-fold.bak',
      () async {
    // Prepare remote document A
    final remoteDir = await makeTempDir('store_remote_');
    final remoteStore = AutomergeStore(testDirectory: remoteDir);
    addTearDown(remoteStore.dispose);
    await remoteStore.appendTask({
      'id': 'remote-task',
      'title': 'From Desktop',
      'estimatedPomodoros': 2,
      'completedPomodoros': 0,
      'isCompleted': false,
    });
    final remoteBin = await remoteStore.getLocalBinary();

    // Case 1: Fresh install adopts remote verbatim (no .bak, no .pre-fold.bak).
    final freshDir = await makeTempDir('store_adopt_');
    final freshStore = AutomergeStore(testDirectory: freshDir);
    addTearDown(freshStore.dispose);
    final adopted = await freshStore.mergeExternalBinary(remoteBin);
    expect(adopted, isNotEmpty);
    expect(freshStore.hasPersistedDoc, isTrue);
    expect(await File('${freshDir.path}/$kAutomergeBackupFileName').exists(), isFalse);
    expect(await File('${freshDir.path}/$kAutomergePreFoldFileName').exists(), isFalse);
    expect(((await freshStore.readAllState())['tasks'] as List).single['id'], 'remote-task');

    // Case 2: Shared history merges as 1 snapshot chunk (.bak created, no .pre-fold.bak).
    await freshStore.appendTask({
      'id': 'local-shared-task',
      'title': 'Added on Mobile',
      'estimatedPomodoros': 1,
      'completedPomodoros': 0,
      'isCompleted': false,
    });
    await remoteStore.patchSettingsFields({'focusDuration': 45});
    final remoteBin2 = await remoteStore.getLocalBinary();
    await freshStore.mergeExternalBinary(remoteBin2);
    expect(await File('${freshDir.path}/$kAutomergeBackupFileName').exists(), isTrue);
    expect(await File('${freshDir.path}/$kAutomergePreFoldFileName').exists(), isFalse);
    final sharedState = await freshStore.readAllState();
    expect((sharedState['tasks'] as List).length, 2);
    expect((sharedState['settings'] as Map)['focusDuration'], 45);

    // Case 3: Disjoint foreign histories -> writes .bak AND .pre-fold.bak and folds both!
    final disjointDir = await makeTempDir('store_disjoint_');
    final disjointStore = AutomergeStore(testDirectory: disjointDir);
    addTearDown(disjointStore.dispose);
    await disjointStore.appendTask({
      'id': 'mobile-only-task',
      'title': 'Offline Mobile Task',
      'estimatedPomodoros': 3,
      'completedPomodoros': 0,
      'isCompleted': false,
    });
    await disjointStore.mergeExternalBinary(remoteBin2);
    expect(await File('${disjointDir.path}/$kAutomergeBackupFileName').exists(), isTrue);
    expect(await File('${disjointDir.path}/$kAutomergePreFoldFileName').exists(), isTrue);
    final foldedState = await disjointStore.readAllState();
    final taskIds = (foldedState['tasks'] as List).map((t) => (t as Map)['id']).toSet();
    expect(taskIds, containsAll(['remote-task', 'mobile-only-task']));
    expect((foldedState['settings'] as Map)['focusDuration'], 45);
  });

  test('mergeExternalBinary rejects corrupt remote and rolls back handle on disk write failure',
      () async {
    final dir = await makeTempDir('store_merge_err_');
    var failMainWrite = false;
    final store = AutomergeStore(
      testDirectory: dir,
      atomicWriter: (file, bytes) async {
        if (failMainWrite && file.path.endsWith(kAutomergeFileName)) {
          throw const FileSystemException('rename failed');
        }
        await file.writeAsBytes(bytes, flush: true);
      },
    );
    addTearDown(store.dispose);
    await store.patchSettingsFields({'focusDuration': 25});

    // Corrupt remote must throw REMOTE_CORRUPT and preserve local state.
    await expectLater(
      store.mergeExternalBinary(Uint8List.fromList([0xDE, 0xAD, 0xBE, 0xEF])),
      throwsA(
        isA<CrdtWriteException>().having((e) => e.code, 'code', 'REMOTE_CORRUPT'),
      ),
    );
    expect(((await store.readAllState())['settings'] as Map)['focusDuration'], 25);

    // Prepare valid remote with different settings.
    final remoteDir = await makeTempDir('store_remote_rollback_');
    final remoteStore = AutomergeStore(testDirectory: remoteDir);
    addTearDown(remoteStore.dispose);
    await remoteStore.patchSettingsFields({'focusDuration': 55});
    final remoteBin = await remoteStore.getLocalBinary();

    // Disk failure during atomic rename MUST keep old in-memory handle intact.
    failMainWrite = true;
    await expectLater(
      store.mergeExternalBinary(remoteBin),
      throwsA(isA<FileSystemException>()),
    );
    failMainWrite = false;
    expect(((await store.readAllState())['settings'] as Map)['focusDuration'], 25);
  });

  test('6-step recovery: transient retry keeps settled retry bytes', () async {
    final dir = await makeTempDir('store_retry_');
    final seed = AutomergeStore(testDirectory: dir);
    await seed.patchSettingsFields({'focusDuration': 35});
    final validBytes = await seed.getLocalBinary();
    await seed.dispose();

    // Simulate first read returning corrupt/partial, settling before retry.
    final mainFile = File('${dir.path}/$kAutomergeFileName');
    await mainFile.writeAsBytes(Uint8List.fromList([1, 2, 3]), flush: true);

    var attempts = 0;
    final store = AutomergeStore(
      testDirectory: dir,
      retryDelay: const Duration(milliseconds: 20),
      loadBytesOverride: (bytes) async {
        attempts++;
        if (attempts == 1) {
          // Writer finishes writing valid bytes before retry fires.
          await mainFile.writeAsBytes(validBytes, flush: true);
          throw const CrdtWriteException('CORRUPT', 'simulated transient partial read');
        }
        return AutomergeDocHandle.loadBytes(bytes: bytes);
      },
    );
    addTearDown(store.dispose);

    final state = await store.readAllState();
    expect(attempts, 2);
    expect((state['settings'] as Map)['focusDuration'], 35);
    expect(await File('${dir.path}/$kAutomergeCorruptFileName').exists(), isFalse);
    // Persisted buffer must match settled validBytes, not the first broken read.
    expect(await store.getLocalBinary(), validBytes);
  });

  test('6-step recovery: truncated trailing chunk recovers valid prefix and stashes .corrupt',
      () async {
    final dir = await makeTempDir('store_trunc_');
    final seed = AutomergeStore(testDirectory: dir);
    await seed.patchSettingsFields({'focusDuration': 42});
    final validPrefix = await seed.getLocalBinary();
    await seed.dispose();

    // Append garbage trailing bytes after valid chunk.
    final corrupted = Uint8List(validPrefix.length + 12)
      ..setRange(0, validPrefix.length, validPrefix)
      ..setRange(validPrefix.length, validPrefix.length + 12,
          [0x85, 0x6F, 0x4A, 0x83, 0x01, 0x02, 0x03, 0x04, 0x01, 0x99, 0x00, 0x00]);
    final mainFile = File('${dir.path}/$kAutomergeFileName');
    await mainFile.writeAsBytes(corrupted, flush: true);

    final recovered = AutomergeStore(
      testDirectory: dir,
      retryDelay: const Duration(milliseconds: 5),
    );
    addTearDown(recovered.dispose);

    final state = await recovered.readAllState();
    expect((state['settings'] as Map)['focusDuration'], 42);
    expect(await File('${dir.path}/$kAutomergeCorruptFileName').exists(), isTrue);
    expect(
      await File('${dir.path}/$kAutomergeCorruptFileName').readAsBytes(),
      corrupted,
    );
  });

  test('6-step recovery: 0-byte file falls back to .bak and abort on .corrupt stash failure (Rule 5)',
      () async {
    final dir = await makeTempDir('store_zero_bak_');
    final seed = AutomergeStore(testDirectory: dir);
    await seed.patchSettingsFields({'focusDuration': 48});
    final bakBytes = await seed.getLocalBinary();
    await seed.dispose();

    await File('${dir.path}/$kAutomergeBackupFileName').writeAsBytes(bakBytes, flush: true);
    await File('${dir.path}/$kAutomergeFileName').writeAsBytes(Uint8List(0), flush: true);

    // First verify Rule 5: if stashing .corrupt fails, recovery MUST abort and
    // leave main file untouched.
    final abortingStore = AutomergeStore(
      testDirectory: dir,
      retryDelay: const Duration(milliseconds: 5),
      atomicWriter: (file, bytes) async {
        if (file.path.endsWith(kAutomergeCorruptFileName)) {
          throw const FileSystemException('disk full on corrupt stash');
        }
        await file.writeAsBytes(bytes, flush: true);
      },
    );
    addTearDown(abortingStore.dispose);
    await expectLater(
      abortingStore.readAllState(),
      throwsA(
        isA<CrdtWriteException>().having((e) => e.code, 'code', 'CORRUPT_STASH_FAILED'),
      ),
    );
    expect(await File('${dir.path}/$kAutomergeFileName').length(), 0);

    // Now allow stash -> recovers cleanly from .bak.
    final recovered = AutomergeStore(
      testDirectory: dir,
      retryDelay: const Duration(milliseconds: 5),
    );
    addTearDown(recovered.dispose);
    expect(((await recovered.readAllState())['settings'] as Map)['focusDuration'], 48);
  });

  test('compaction writes .bak, sets flag before main write, and shrinks accumulated history',
      () async {
    final dir = await makeTempDir('store_compact_');
    final seed = AutomergeStore(testDirectory: dir);
    for (var i = 0; i < 30; i++) {
      await seed.patchSettingsFields({'focusDuration': 20 + (i % 20)});
    }
    final bloatedSize = await File('${dir.path}/$kAutomergeFileName').length();
    await seed.dispose();

    final events = <String>[];
    final compacted = AutomergeStore(
      testDirectory: dir,
      compactionThresholdBytes: 100, // force compaction on load
      onCompactedSetFlag: () async => events.add('flag_set'),
      atomicWriter: (file, bytes) async {
        events.add('write:${file.uri.pathSegments.last}');
        await file.writeAsBytes(bytes, flush: true);
      },
    );
    addTearDown(compacted.dispose);

    final state = await compacted.readAllState();
    expect((state['settings'] as Map)['focusDuration'], 20 + (29 % 20));
    expect(events, [
      'write:$kAutomergeBackupFileName',
      'flag_set',
      'write:$kAutomergeFileName',
    ]);
    final compactedSize = await File('${dir.path}/$kAutomergeFileName').length();
    expect(compactedSize, lessThan(bloatedSize));
  });

  test('replaceAllDataAtomic preserves timerState and unknown future root keys',
      () async {
    final dir = await makeTempDir('store_replace_');
    final store = AutomergeStore(testDirectory: dir);
    addTearDown(store.dispose);

    await store.setRootProperty('timerState', {'timeLeft': 900, 'isRunning': true});
    await store.setRootProperty('futureDesktopFeature', {'enabled': true});
    await store.patchSettingsFields({'focusDuration': 25});
    await store.appendTask({
      'id': 'old-task',
      'title': 'Old',
      'estimatedPomodoros': 1,
      'completedPomodoros': 0,
      'isCompleted': false,
    });

    await store.replaceAllDataAtomic(
      {
        'settings': {'focusDuration': 50},
        'tasks': [
          {
            'id': 'new-task',
            'title': 'Imported',
            'estimatedPomodoros': 2,
            'completedPomodoros': 0,
            'isCompleted': false,
          }
        ],
        'walkthroughState': 'dismissed',
      },
      clearMissing: true,
    );

    final state = await store.readAllState();
    expect((state['settings'] as Map)['focusDuration'], 50);
    expect((state['tasks'] as List).single['id'], 'new-task');
    expect(state['walkthroughState'], 'dismissed');
    expect((state['timerState'] as Map)['timeLeft'], 900);
    expect((state['futureDesktopFeature'] as Map)['enabled'], isTrue);
  });

  test('dispose rejects subsequent mutations with DISPOSED', () async {
    final dir = await makeTempDir('store_dispose_');
    final store = AutomergeStore(testDirectory: dir);
    await store.patchSettingsFields({'focusDuration': 25});
    await store.dispose();

    await expectLater(
      store.patchSettingsFields({'focusDuration': 30}),
      throwsA(isA<CrdtWriteException>().having((e) => e.code, 'code', 'DISPOSED')),
    );
  });

  test('fresh install failed first write is NOT wiped by sync merge and self-heals on getLocalBinary',
      () async {
    final remoteDir = await makeTempDir('store_remote_first_fail_');
    final remoteStore = AutomergeStore(testDirectory: remoteDir);
    addTearDown(remoteStore.dispose);
    await remoteStore.appendTask({
      'id': 'remote-t1',
      'title': 'From Cloud',
      'estimatedPomodoros': 1,
      'completedPomodoros': 0,
      'isCompleted': false,
    });
    final remoteBin = await remoteStore.getLocalBinary();

    final dir = await makeTempDir('store_fresh_fail_');
    var failWrites = true;
    final store = AutomergeStore(
      testDirectory: dir,
      atomicWriter: (file, bytes) async {
        if (failWrites) throw const FileSystemException('ENOSPC on first write');
        await file.writeAsBytes(bytes, flush: true);
      },
    );
    addTearDown(store.dispose);

    await expectLater(
      store.appendTask({
        'id': 'local-unsaved',
        'title': 'Local First Edit',
        'estimatedPomodoros': 1,
        'completedPomodoros': 0,
        'isCompleted': false,
      }),
      throwsA(isA<CrdtWriteException>()),
    );
    expect(store.hasPersistedDoc, isFalse);
    expect(store.requiresFullSave, isTrue);

    // Even before disk recovers, mergeExternalBinary must FOLD (never adopt & wipe).
    failWrites = false;
    await store.mergeExternalBinary(remoteBin);
    final ids = ((await store.readAllState())['tasks'] as List)
        .map((t) => (t as Map)['id'])
        .toSet();
    expect(ids, containsAll(['remote-t1', 'local-unsaved']));
  });
}
