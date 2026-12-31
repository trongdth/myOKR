import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/dropbox_service.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';
import 'package:myokr_mobile/src/storage/automerge_store.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'helpers/ffi_test_helper.dart';

class _NoOpTasksStore extends InMemoryAutomergeStore {
  bool persistDiffs = false;
  String? lastPrevTasksJson;

  _NoOpTasksStore({super.initialState, super.hasPersistedDoc});

  @override
  Future<bool> applyTasksDiffInPlace(
    String prevTasksJson,
    List<Map<String, dynamic>> nextTasks,
  ) async {
    lastPrevTasksJson = prevTasksJson;
    if (!persistDiffs) return false;
    return super.applyTasksDiffInPlace(prevTasksJson, nextTasks);
  }
}

class _ScriptedDropboxService extends DropboxService {
  Future<bool> Function({
    required Future<Uint8List> Function() getLocalBinary,
    required Future<Uint8List> Function(Uint8List remoteBinary)
        mergeExternalBinary,
    required bool forceUpload,
    required bool compactedSinceLastSync,
  })? onSync;

  @override
  Future<bool> syncWithDropbox({
    required String clientId,
    required String refreshToken,
    required Future<Uint8List> Function() getLocalBinary,
    required Future<Uint8List> Function(Uint8List remoteBinary)
        mergeExternalBinary,
    Future<bool> Function(Uint8List remoteBinary)? sharesHistoryWithRemote,
    bool forceUpload = false,
    bool compactedSinceLastSync = false,
  }) async {
    if (onSync != null) {
      return onSync!(
        getLocalBinary: getLocalBinary,
        mergeExternalBinary: mergeExternalBinary,
        forceUpload: forceUpload,
        compactedSinceLastSync: compactedSinceLastSync,
      );
    }
    return true;
  }
}

void main() {
  setUpAll(() async {
    await initRustLibForTest();
  });

  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    FlutterSecureStorage.setMockInitialValues(<String, String>{});
  });

  Future<(AutomergeStore, OkrStorage, PomodoroStorage, StorageProvider)>
      createProvider(
    String prefix, {
    DropboxService? dropboxService,
    DateTime Function()? clock,
  }) async {
    final tempDir = await Directory.systemTemp.createTemp(prefix);
    addTearDown(() async {
      if (await tempDir.exists()) {
        await tempDir.delete(recursive: true);
      }
    });
    final store = AutomergeStore(testDirectory: tempDir);
    addTearDown(store.dispose);
    final okrStorage = OkrStorage(testDirectory: tempDir, store: store);
    final pomodoroStorage =
        PomodoroStorage(testDirectory: tempDir, store: store);
    final provider = StorageProvider(
      okrStorage: okrStorage,
      pomodoroStorage: pomodoroStorage,
      dropboxService: dropboxService,
      clock: clock,
    );
    addTearDown(provider.dispose);
    return (store, okrStorage, pomodoroStorage, provider);
  }

  test('StorageProvider loads data correctly via single readAllState',
      () async {
    final (_, okrStorage, pomodoroStorage, provider) =
        await createProvider('provider_test_');

    await pomodoroStorage.saveSettings({'focusDuration': 50});
    await okrStorage.saveCycles([
      {'id': 'c1', 'month': 5, 'year': 2026, 'isActive': true}
    ]);

    expect(provider.isLoading, true);

    await provider.loadAllData();

    expect(provider.isLoading, false);
    expect(provider.settings['focusDuration'], 50);
    expect(provider.cycles.length, 1);
    expect(provider.activeCycle?['id'], 'c1');

    // Silent reload must refresh without flipping isLoading.
    await pomodoroStorage.saveSettings({'focusDuration': 45});
    var sawLoadingTrue = false;
    provider.addListener(() {
      if (provider.isLoading) sawLoadingTrue = true;
    });
    await provider.reloadFromStore();
    expect(sawLoadingTrue, isFalse);
    expect(provider.settings['focusDuration'], 45);
  });

  test('StorageProvider calculates getEffectiveCurrentValue across all 5 modes',
      () async {
    final (_, _, _, provider) = await createProvider('provider_kr_calc_');

    provider.cycles = [
      {'id': 'c1', 'month': 4, 'year': 2026, 'name': 'May 2026', 'isActive': true}
    ];
    provider.objectives = [
      {'id': 'o1', 'cycleId': 'c1', 'title': 'Obj 1'}
    ];
    provider.settings = {'focusDuration': 30};
    provider.tasks = [
      {
        'id': 't1',
        'keyResultId': 'kr-pomos',
        'completedPomodoros': 4,
        'isCompleted': true
      },
      {
        'id': 't2',
        'keyResultId': 'kr-pomos',
        'completedPomodoros': 2,
        'isCompleted': false
      },
      {
        'id': 't3',
        'keyResultId': 'kr-tasks',
        'completedPomodoros': 1,
        'isCompleted': true
      },
      {
        'id': 't4',
        'keyResultId': 'kr-tasks',
        'completedPomodoros': 0,
        'isCompleted': false
      },
    ];
    provider.habits = [
      {
        'id': 'h1',
        'ticks': ['2026-05-01', '2026-05-05', '2026-06-01']
      }
    ];

    final krManual = {
      'id': 'kr-man',
      'objectiveId': 'o1',
      'completionMode': 'manual',
      'currentValue': 7
    };
    final krFocusHours = {
      'id': 'kr-pomos',
      'objectiveId': 'o1',
      'completionMode': 'focus_hours',
      'currentValue': 0
    };
    final krFocusPomos = {
      'id': 'kr-pomos',
      'objectiveId': 'o1',
      'completionMode': 'focus_pomodoros',
      'currentValue': 0
    };
    final krCompletedTasks = {
      'id': 'kr-tasks',
      'objectiveId': 'o1',
      'completionMode': 'completed_tasks',
      'currentValue': 0
    };
    final krHabit = {
      'id': 'kr-habit',
      'objectiveId': 'o1',
      'completionMode': 'habit',
      'habitId': 'h1',
      'currentValue': 0
    };

    expect(provider.getEffectiveCurrentValue(krManual), 7.0);
    expect(provider.getEffectiveCurrentValue(krFocusHours), 3.0);
    expect(provider.getEffectiveCurrentValue(krFocusPomos), 6.0);
    expect(provider.getEffectiveCurrentValue(krCompletedTasks), 1.0);
    expect(provider.getEffectiveCurrentValue(krHabit), 2.0);
  });

  test('StorageProvider KR CRUD, derived KR edit, and confidence update',
      () async {
    final (_, _, _, provider) = await createProvider('provider_kr_crud_');

    await provider.saveKeyResult({
      'objectiveId': 'o1',
      'title': 'New KR',
      'targetValue': 10,
      'currentValue': 2,
      'unit': 'items',
      'completionMode': 'manual',
      'confidence': 'on_track',
    });

    expect(provider.keyResults.length, 1);
    final kr = provider.keyResults.first;
    expect(kr['title'], 'New KR');
    expect(kr['confidence'], 'on_track');

    final krId = kr['id'] as String;

    await provider.updateKRConfidence(krId, 'at_risk');
    expect(provider.keyResults.first['confidence'], 'at_risk');

    // Editing a derived KR (carrying stale currentValue: 0 from the form sheet)
    // and updating its confidence must NOT trip DERIVED_KR_READONLY.
    await provider.saveKeyResult({
      'objectiveId': 'o1',
      'title': 'Focus KR',
      'targetValue': 20,
      'currentValue': 0,
      'unit': 'pomos',
      'completionMode': 'focus_pomodoros',
      'confidence': 'not_set',
    });
    final derivedKr = provider.keyResults
        .firstWhere((k) => k['completionMode'] == 'focus_pomodoros');
    await provider.saveKeyResult({
      ...derivedKr,
      'title': 'Focus KR Renamed',
      'currentValue': 0,
    });
    await provider.updateKRConfidence(derivedKr['id'] as String, 'on_track');
    final updatedDerived = provider.keyResults
        .firstWhere((k) => k['id'] == derivedKr['id']);
    expect(updatedDerived['title'], 'Focus KR Renamed');
    expect(updatedDerived['confidence'], 'on_track');

    await provider.deleteKeyResult(krId);
    expect(provider.keyResults.any((k) => k['id'] == krId), isFalse);
  });

  test(
      'StorageProvider getEffectiveCurrentValueAsOf, repairReviews and syncKeyResultsFromReviews',
      () async {
    final (_, okrStorage, pomodoroStorage, provider) =
        await createProvider('provider_review_repair_');

    // Seed storage directly so Rule-11 in-place repair mutates persisted doc.
    await okrStorage.saveCycles([
      {'id': 'c1', 'month': 4, 'year': 2026, 'name': 'May 2026', 'isActive': true}
    ]);
    await okrStorage.saveObjectives([
      {'id': 'o1', 'cycleId': 'c1', 'title': 'Obj 1'}
    ]);
    await okrStorage.saveKeyResults([
      {
        'id': 'kr-1',
        'objectiveId': 'o1',
        'title': 'Focus Pomos KR',
        'targetValue': 10,
        'currentValue': 0,
        'completionMode': 'focus_pomodoros',
        'confidence': 'not_set',
      }
    ]);
    await pomodoroStorage.saveSettings({'focusDuration': 25});
    await pomodoroStorage.saveTasks([
      {
        'id': 't1',
        'keyResultId': 'kr-1',
        'completedPomodoros': 5,
        'isCompleted': true,
        'completedAt': '2026-05-06T10:00:00Z'
      }
    ]);
    await pomodoroStorage.saveHistory([
      {
        'date': '2026-05-05',
        'completedPomodoros': 3,
        'sessions': [
          {
            'startedAt': '2026-05-05T09:00:00Z',
            'type': 'focus',
            'taskId': 't1',
            'completed': true
          },
          {
            'startedAt': '2026-05-05T10:00:00Z',
            'type': 'focus',
            'taskId': 't1',
            'completed': true
          },
          {
            'startedAt': '2026-05-05T11:00:00Z',
            'type': 'focus',
            'taskId': 't1',
            'completed': true
          },
        ]
      },
      {
        'date': '2026-05-08',
        'completedPomodoros': 2,
        'sessions': [
          {
            'startedAt': '2026-05-08T09:00:00Z',
            'type': 'focus',
            'taskId': 't1',
            'completed': true
          },
          {
            'startedAt': '2026-05-08T10:00:00Z',
            'type': 'focus',
            'taskId': 't1',
            'completed': true
          },
        ]
      }
    ]);
    await okrStorage.saveReviews([
      {
        'id': 'r1',
        'weekStartDate': '2026-05-04',
        'weekEndDate': '2026-05-10',
        'cycleId': 'c1',
        'completedAt': '2026-05-10T18:00:00Z',
        'entries': [
          {
            'keyResultId': 'kr-1',
            'previousValue': 0.0,
            'currentValue': 1.0, // Stale! Correct is 5.0
            'confidence': 'on_track',
          }
        ]
      }
    ]);

    await provider.loadAllData();

    // As of 2026-05-06: 3 sessions completed on May 5th
    final asOfMay6 =
        provider.getEffectiveCurrentValueAsOf(provider.keyResults.first, '2026-05-06');
    expect(asOfMay6, 3.0);

    // As of 2026-05-10: 3 + 2 = 5 sessions
    final asOfMay10 =
        provider.getEffectiveCurrentValueAsOf(provider.keyResults.first, '2026-05-10');
    expect(asOfMay10, 5.0);

    // Verify review entry repaired to 5.0 AND persisted to Automerge.
    final repairedEntry = provider.reviews.first['entries'].first;
    expect(repairedEntry['currentValue'], 5.0);
    expect(provider.keyResults.first['currentValue'], 5.0);
    expect(provider.keyResults.first['confidence'], 'on_track');

    final persistedKrs = await okrStorage.loadKeyResults();
    expect(persistedKrs.first['currentValue'], 5.0);
    expect(persistedKrs.first['confidence'], 'on_track');
  });

  test('StorageProvider handles Dropbox connect, disconnect, and syncData',
      () async {
    final (_, _, _, provider) = await createProvider('provider_sync_');

    expect(provider.isDropboxConnected, false);
    expect(provider.lastSyncTime, isNull);

    await provider.initSync();
    expect(provider.isDropboxConnected, false);

    await provider.disconnectDropbox();
    expect(provider.isDropboxConnected, false);
  });

  test('saving a review preserves fields the mobile wizard does not own',
      () async {
    final (_, okrStorage, _, provider) =
        await createProvider('provider_review_merge_');

    await okrStorage.saveReviews([
      {
        'id': 'rev-w1',
        'weekStartDate': '2026-08-31',
        'weekEndDate': '2026-09-06',
        'cycleId': 'c-sep',
        'completedAt': '2026-09-07T20:00:00.000Z',
        'entries': [
          {
            'keyResultId': 'kr-1',
            'previousValue': 0,
            'currentValue': 4,
            'confidence': 'on_track'
          }
        ],
        'prompts': [
          {
            'id': 'p-1',
            'type': 'one_change',
            'text': 'One change for next week?',
            'answer': 'Timebox coverage.'
          }
        ],
        'pomodoroStats': {
          'totalPomodoros': 4,
          'totalFocusMinutes': 100,
          'tasksCompleted': 1,
          'pomodorosByKeyResult': {'kr-1': 4},
        },
      }
    ]);

    await provider.loadAllData();
    expect(provider.reviews.length, 1);

    await provider.saveReview(<String, dynamic>{
      'weekStartDate': '2026-08-31',
      'weekEndDate': '2026-09-06',
      'cycleId': 'c-sep',
      'completedAt': '2026-09-08T09:00:00.000Z',
      'entries': [
        {
          'keyResultId': 'kr-1',
          'previousValue': 0,
          'currentValue': 5,
          'confidence': 'on_track'
        }
      ],
      'reflection': null,
      'pomodoroStats': {
        'totalPomodoros': 5,
        'totalFocusMinutes': 125,
        'tasksCompleted': 1,
        'pomodorosByKeyResult': {'kr-1': 5},
      },
    });

    final stored = (await okrStorage.loadReviews()).single;
    expect(stored['prompts'], isNotNull,
        reason: 'desktop reflect answers must survive');
    expect((stored['prompts'] as List).single['answer'], 'Timebox coverage.');
    expect(stored['completedAt'], '2026-09-08T09:00:00.000Z');
    expect((stored['entries'] as List).single['currentValue'], 5);
  });

  test(
      'saving a review treats null-valued keys as not owned, and inserts cleanly',
      () async {
    final (_, okrStorage, _, provider) =
        await createProvider('provider_review_null_');

    await okrStorage.saveReviews([
      {
        'id': 'rev-w2',
        'weekStartDate': '2026-09-07',
        'weekEndDate': '2026-09-13',
        'cycleId': 'c-sep',
        'completedAt': '2026-09-14T20:00:00.000Z',
        'entries': <dynamic>[],
        'reflection': 'Kept the mornings free.',
        'pomodoroStats': {
          'totalPomodoros': 0,
          'totalFocusMinutes': 0,
          'tasksCompleted': 0,
          'pomodorosByKeyResult': <String, int>{},
        },
      }
    ]);

    await provider.loadAllData();

    await provider.saveReview(<String, dynamic>{
      'weekStartDate': '2026-09-07',
      'weekEndDate': '2026-09-13',
      'cycleId': 'c-sep',
      'completedAt': '2026-09-15T09:00:00.000Z',
      'entries': <dynamic>[],
      'reflection': null,
      'pomodoroStats': {
        'totalPomodoros': 1,
        'totalFocusMinutes': 25,
        'tasksCompleted': 0,
        'pomodorosByKeyResult': <String, int>{},
      },
    });

    final stored = (await okrStorage.loadReviews()).single;
    expect(stored['reflection'], 'Kept the mornings free.',
        reason: 'a null from the wizard means "no opinion", not "erase"');
    expect(stored['completedAt'], '2026-09-15T09:00:00.000Z');

    await provider.saveReview(<String, dynamic>{
      'weekStartDate': '2026-09-14',
      'weekEndDate': '2026-09-20',
      'cycleId': 'c-sep',
      'completedAt': '2026-09-21T09:00:00.000Z',
      'entries': <dynamic>[],
      'reflection': null,
      'pomodoroStats': {
        'totalPomodoros': 0,
        'totalFocusMinutes': 0,
        'tasksCompleted': 0,
        'pomodorosByKeyResult': <String, int>{},
      },
    });
    final all = await okrStorage.loadReviews();
    expect(all.length, 2);
    final inserted = all.firstWhere((r) => r['weekStartDate'] == '2026-09-14');
    expect((inserted['id'] as String?)?.isNotEmpty, true);
    expect(inserted['completedAt'], '2026-09-21T09:00:00.000Z');
  });

  test(
      'syncData reloads merged disk state if upload fails after merge, and never disconnects on 5xx',
      () async {
    final remoteDir = await Directory.systemTemp.createTemp('remote_sync_');
    addTearDown(() => remoteDir.delete(recursive: true));
    final remoteStore = AutomergeStore(testDirectory: remoteDir);
    addTearDown(remoteStore.dispose);
    await remoteStore.patchSettingsFields({'focusDuration': 55});
    final remoteBin = await remoteStore.getLocalBinary();

    final service = _ScriptedDropboxService()
      ..onSync = ({
        required getLocalBinary,
        required mergeExternalBinary,
        required forceUpload,
        required compactedSinceLastSync,
      }) async {
        await mergeExternalBinary(remoteBin);
        throw const DropboxSyncException('Dropbox 503 outage', statusCode: 503);
      };

    final (_, _, _, provider) =
        await createProvider('provider_post_merge_', dropboxService: service);
    provider.dropboxClientId = 'client-1';
    provider.dropboxRefreshToken = 'rt-1';
    await provider.loadAllData();
    expect(provider.settings['focusDuration'], 25);

    final ok = await provider.syncData();
    expect(ok, isFalse);
    // Must stay connected on 5xx!
    expect(provider.isDropboxConnected, isTrue);
    // Merged remote data persisted on disk MUST be reflected in RAM.
    expect(provider.settings['focusDuration'], 55);
  });

  test('syncData disconnects ONLY on DropboxAuthException and gates canForceOverwrite',
      () async {
    final service = _ScriptedDropboxService();
    final (_, _, pomodoroStorage, provider) =
        await createProvider('provider_auth_err_', dropboxService: service);
    provider.dropboxClientId = 'client-1';
    provider.dropboxRefreshToken = 'rt-1';

    // Fresh install + REMOTE_CORRUPT -> canForceOverwrite MUST remain false
    // (no local doc exists to overwrite cloud with).
    service.onSync = ({
      required getLocalBinary,
      required mergeExternalBinary,
      required forceUpload,
      required compactedSinceLastSync,
    }) async {
      await mergeExternalBinary(Uint8List.fromList([0xDE, 0xAD]));
      return true;
    };
    expect(await provider.syncData(), isFalse);
    expect(provider.canForceOverwrite, isFalse);
    expect(provider.isDropboxConnected, isTrue);

    // Once local doc exists + REMOTE_CORRUPT -> canForceOverwrite becomes true.
    await pomodoroStorage.saveSettings({'focusDuration': 30});
    expect(await provider.syncData(), isFalse);
    expect(provider.canForceOverwrite, isTrue);
    expect(provider.isDropboxConnected, isTrue);

    // DropboxAuthException disconnects cleanly.
    service.onSync = ({
      required getLocalBinary,
      required mergeExternalBinary,
      required forceUpload,
      required compactedSinceLastSync,
    }) async {
      throw const DropboxAuthException('revoked', statusCode: 401);
    };
    expect(await provider.syncData(), isFalse);
    expect(provider.isDropboxConnected, isFalse);
    expect(provider.canForceOverwrite, isFalse);
  });

  test('replaceAllData and clearAllData operate atomically and preserve unknown keys',
      () async {
    final (_, okrStorage, pomodoroStorage, provider) =
        await createProvider('provider_replace_');

    await okrStorage.saveProperty('futureKey', {'v': 1});
    await pomodoroStorage.saveTimerState({
      'sessionType': 'focus',
      'timeLeft': 1200,
      'isRunning': true,
      'lastUpdated': '2026-08-01T00:00:00.000Z',
    });

    await provider.replaceAllData(
      {
        'settings': {'focusDuration': 45},
        'habits': [
          {
            'id': 'h1',
            'name': 'Read',
            'status': 'in_progress',
            'ticks': ['2026-08-01']
          }
        ],
        'walkthroughState': 'seen',
      },
      clearMissing: false,
    );
    expect(provider.settings['focusDuration'], 45);
    expect(provider.habits.single['id'], 'h1');
    expect(provider.walkthroughState, 'seen');
    expect(await okrStorage.getProperty('futureKey'), {'v': 1});

    await provider.clearAllData();
    expect(provider.habits, isEmpty);
    expect(provider.walkthroughState, 'not_seen');
    expect(await pomodoroStorage.loadTimerState(), isNull);
    expect(await okrStorage.getProperty('futureKey'), {'v': 1});
  });

  test('deletableCycleIds mirrors all 4 Rust guards (including today week & reviews)',
      () async {
    // Mon 2026-08-31 -> Sunday is 2026-09-06 -> September 2026 is today's active Day-plan cycle!
    final (_, okrStorage, _, provider) = await createProvider(
      'provider_deletable_',
      clock: () => DateTime(2026, 8, 31),
    );

    await okrStorage.saveCycles([
      {'id': 'c-aug', 'month': 7, 'year': 2026, 'name': 'August 2026', 'isActive': true},
      {'id': 'c-sep', 'month': 8, 'year': 2026, 'name': 'September 2026', 'isActive': false},
      {'id': 'c-oct-rev', 'month': 9, 'year': 2026, 'name': 'October 2026', 'isActive': false},
      {'id': 'c-nov-ok', 'month': 10, 'year': 2026, 'name': 'November 2026', 'isActive': false},
    ]);
    await okrStorage.saveReviews([
      {
        'id': 'r-oct',
        'weekStartDate': '2026-10-05',
        'weekEndDate': '2026-10-11',
        'cycleId': 'c-oct-rev',
        'entries': <dynamic>[],
      }
    ]);

    await provider.loadAllData();
    // c-aug: current month (not future)
    // c-sep: active Day-plan cycle for 2026-08-31's week
    // c-oct-rev: referenced by review
    // c-nov-ok: future, not active today, empty objectives, empty reviews!
    expect(provider.deletableCycleIds, {'c-nov-ok'});

    await provider.deleteCycle('c-nov-ok');
    expect(provider.cycles.any((c) => c['id'] == 'c-nov-ok'), isFalse);
  });

  test('disconnectDropbox mid-sync cancels cleanly without null crash or post-disconnect merge',
      () async {
    final service = _ScriptedDropboxService();
    final (_, _, _, provider) =
        await createProvider('provider_disconnect_race_', dropboxService: service);
    provider.dropboxClientId = 'client-1';
    provider.dropboxRefreshToken = 'rt-1';

    var mergeRan = false;
    service.onSync = ({
      required getLocalBinary,
      required mergeExternalBinary,
      required forceUpload,
      required compactedSinceLastSync,
    }) async {
      await provider.disconnectDropbox();
      await mergeExternalBinary(Uint8List.fromList([1, 2, 3]));
      mergeRan = true;
      return true;
    };

    final ok = await provider.syncData();
    expect(ok, isFalse);
    expect(mergeRan, isFalse);
    expect(provider.isDropboxConnected, isFalse);
    expect(provider.syncError, isNull);
  });

  test(
      'saveTasks persists edits, additions, and deletions on legacy ID-less tasks across reload',
      () async {
    final (_, okrStorage, _, provider) =
        await createProvider('provider_unkeyed_tasks_');

    await okrStorage.saveProperty('tasks', [
      {
        'title': 'Legacy task',
        'estimatedPomodoros': 1,
        'completedPomodoros': 0,
        'isCompleted': false,
      },
    ]);

    await provider.loadAllData();
    expect(provider.tasks.length, 1);
    expect(provider.tasks.single['title'], 'Legacy task');

    final edited = [
      {
        ...provider.tasks.single,
        'title': 'Legacy task edited',
        'isCompleted': true,
      },
    ];
    await provider.saveTasks(edited);
    await provider.reloadFromStore();
    expect(provider.tasks.length, 1);
    expect(provider.tasks.single['title'], 'Legacy task edited');
    expect(provider.tasks.single['isCompleted'], isTrue);

    // Replace with a different newly added ID-less task (delete + add)
    await provider.saveTasks([
      {
        'title': 'Imported no-id',
        'estimatedPomodoros': 2,
        'completedPomodoros': 0,
        'isCompleted': false,
      },
    ]);
    await provider.reloadFromStore();
    expect(provider.tasks.length, 1);
    expect(provider.tasks.single['title'], 'Imported no-id');
  });

  test(
      'saveTasks reloads UI and does not advance baseline when applyTasksDiffInPlace reports no-op on differing payload',
      () async {
    final store = _NoOpTasksStore(
      initialState: {
        'tasks': [
          {
            'id': 't1',
            'title': 'Original',
            'estimatedPomodoros': 1,
            'completedPomodoros': 0,
            'isCompleted': false,
            'bucket': 'backlog',
          },
        ],
      },
      hasPersistedDoc: true,
    );
    final provider = StorageProvider(
      okrStorage: OkrStorage(store: store),
      pomodoroStorage: PomodoroStorage(store: store),
    );
    addTearDown(provider.dispose);

    await provider.loadAllData();
    expect(provider.tasks.single['title'], 'Original');

    // Store refuses/no-ops the diff (returns false) for a differing payload.
    await provider.saveTasks([
      {...provider.tasks.single, 'title': 'Unwritten edit'},
    ]);

    // UI must reload true disk state instead of drifting silently.
    expect(provider.tasks.single['title'], 'Original');

    // Subsequent real save must diff against 'Original', NOT 'Unwritten edit'.
    store.persistDiffs = true;
    await provider.saveTasks([
      {...provider.tasks.single, 'title': 'Unwritten edit'},
    ]);
    expect(store.lastPrevTasksJson, contains('"Original"'));
    expect(store.lastPrevTasksJson, isNot(contains('"Unwritten edit"')));
    expect(provider.tasks.single['title'], 'Unwritten edit');
  });
}
