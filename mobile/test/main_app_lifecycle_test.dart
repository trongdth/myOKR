import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/main.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';

import 'helpers/ffi_test_helper.dart';

class _LifecycleRecordingProvider extends StorageProvider {
  _LifecycleRecordingProvider(InMemoryAutomergeStore store)
      : super(
          okrStorage: OkrStorage(store: store),
          pomodoroStorage: PomodoroStorage(store: store),
        ) {
    isLoading = false;
  }

  int pauseCalls = 0;
  int resumeCalls = 0;
  int flushCalls = 0;

  @override
  void pauseSync() {
    pauseCalls++;
  }

  @override
  void resumeSync() {
    resumeCalls++;
  }

  @override
  Future<bool> flushPendingWrites({
    Duration timeout = const Duration(seconds: 5),
  }) async {
    flushCalls++;
    return true;
  }

  @override
  Future<void> initSync() async {}

  @override
  Future<void> loadAllData() async {
    isLoading = false;
    notifyListeners();
  }
}

void main() {
  testWidgets(
      'MyApp pauses sync and flushes writes on inactive/paused/detached, and resumes on resumed',
      (tester) async {
    final store = InMemoryAutomergeStore();
    final provider = _LifecycleRecordingProvider(store);

    await tester.pumpWidget(MyApp(provider: provider));
    await tester.pump();

    expect(provider.pauseCalls, 0);
    expect(provider.resumeCalls, 0);
    expect(provider.flushCalls, 0);

    // Backgrounded: inactive -> hidden -> paused.
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await tester.pump();
    expect(provider.pauseCalls, 1);
    expect(provider.flushCalls, 1);

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    await tester.pump();
    expect(provider.pauseCalls, 2);
    expect(provider.flushCalls, 1);

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await tester.pump();
    expect(provider.pauseCalls, 3);
    expect(provider.flushCalls, 2);

    // Foregrounded: hidden -> inactive -> resumed.
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    expect(provider.resumeCalls, 1);

    // App shutting down: inactive -> hidden -> paused -> detached flushes too.
    final flushBeforeDetach = provider.flushCalls;
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.detached);
    await tester.pump();
    expect(provider.flushCalls, flushBeforeDetach + 3);
  });
}
