import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:path_provider_platform_interface/path_provider_platform_interface.dart';

import 'helpers/ffi_test_helper.dart';

class _CountingPathProvider extends PathProviderPlatform {
  _CountingPathProvider(this.documentsPath);

  final String documentsPath;
  static int resolveCount = 0;

  @override
  Future<String?> getApplicationDocumentsPath() async {
    resolveCount++;
    return documentsPath;
  }
}

void main() {
  setUpAll(() async {
    await initRustLibForTest();
  });

  test('OkrStorage CRUD and defensive normalization tests', () async {
    final tempDir = await Directory.systemTemp.createTemp('okr_test');
    addTearDown(() => tempDir.delete(recursive: true));
    final storage = OkrStorage(testDirectory: tempDir);
    addTearDown(storage.store.dispose);

    // 1. Initial state should be empty
    final initialCycles = await storage.loadCycles();
    expect(initialCycles, isEmpty);

    // 2. Add a cycle
    final newCycle = {
      'id': 'cycle-1',
      'name': 'Test Cycle',
      'month': 5,
      'year': 2026,
      'isActive': true,
      'createdAt': '2026-06-23T00:00:00.000Z',
    };
    await storage.saveCycles([newCycle]);

    // 3. Load and verify
    final loadedCycles = await storage.loadCycles();
    expect(loadedCycles.length, 1);
    expect(loadedCycles[0]['id'], 'cycle-1');
    expect(loadedCycles[0]['name'], 'Test Cycle');
    expect(loadedCycles[0]['month'], 5);
    expect(loadedCycles[0]['year'], 2026);
    expect(loadedCycles[0]['isActive'], true);

    // 4. Test Key Results with malformed confidence & completionMode
    final malformedKR = {
      'id': 'kr-1',
      'objectiveId': 'obj-1',
      'title': 'Test KR',
      'targetValue': 'not a number',
      'confidence': 'super_high',
      'completionMode': 'unknown_mode',
    };
    await storage.saveKeyResults([malformedKR]);

    final loadedKRs = await storage.loadKeyResults();
    expect(loadedKRs.length, 1);
    expect(loadedKRs[0]['targetValue'], 0);
    expect(loadedKRs[0]['confidence'], 'not_set');
    expect(loadedKRs[0]['completionMode'], 'manual');

    // 5. Test Reviews array saving and loading
    final reviewData = [
      {
        'id': 'rev-1',
        'weekStartDate': '2026-05-04',
        'weekEndDate': '2026-05-10',
        'cycleId': 'cycle-1',
        'entries': <dynamic>[],
        'pomodoroStats': {
          'totalPomodoros': 10,
          'totalFocusMinutes': 250,
          'tasksCompleted': 3,
          'pomodorosByKeyResult': <String, dynamic>{},
        },
      }
    ];
    await storage.saveReviews(reviewData);

    final loadedReviews = await storage.loadReviews();
    expect(loadedReviews.length, 1);
    expect(loadedReviews[0]['id'], 'rev-1');
    expect(loadedReviews[0]['pomodoroStats']['totalPomodoros'], 10);
  });

  test('the documents directory is resolved only once across accesses',
      () async {
    final tempDir = await Directory.systemTemp.createTemp('dir_cache_test');
    addTearDown(() => tempDir.delete(recursive: true));

    final original = PathProviderPlatform.instance;
    PathProviderPlatform.instance = _CountingPathProvider(tempDir.path);
    addTearDown(() => PathProviderPlatform.instance = original);
    _CountingPathProvider.resolveCount = 0;

    // No testDirectory — exercises the real resolution path with valid CRDT ops.
    final storage = OkrStorage();
    addTearDown(storage.store.dispose);
    await storage.ensureCycleForMonth(5, 2026, requestedId: 'c-cache-1');
    final bin = await storage.getAutomergeBinary();
    expect(bin, isNotEmpty);

    expect(_CountingPathProvider.resolveCount, 1);
  });

  test('concurrent first accesses share a single resolution', () async {
    final tempDir = await Directory.systemTemp.createTemp('dir_cache_test');
    addTearDown(() => tempDir.delete(recursive: true));

    final original = PathProviderPlatform.instance;
    PathProviderPlatform.instance = _CountingPathProvider(tempDir.path);
    addTearDown(() => PathProviderPlatform.instance = original);
    _CountingPathProvider.resolveCount = 0;

    final storage = OkrStorage();
    addTearDown(storage.store.dispose);
    await Future.wait([
      storage.ensureCycleForMonth(5, 2026, requestedId: 'c-cache-2'),
      storage.getAutomergeBinary(),
    ]);

    expect(_CountingPathProvider.resolveCount, 1);
  });
}
