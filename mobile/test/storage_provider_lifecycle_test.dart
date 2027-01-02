import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/dropbox_service.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';
import 'package:myokr_mobile/src/storage/automerge_store.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'helpers/ffi_test_helper.dart';

class _ThrowingSecureStorage extends FlutterSecureStorage {
  @override
  Future<void> write({
    required String key,
    required String? value,
    AppleOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    AppleOptions? mOptions,
    WindowsOptions? wOptions,
  }) async {
    throw Exception('keychain unavailable');
  }
}

class _ConnectingDropboxService extends DropboxService {
  bool? lastCompactedFlag;

  @override
  Future<String> exchangeDropboxCode(
    String clientId,
    String code,
    String codeVerifier, {
    required String expectedState,
    required String returnedState,
  }) async =>
      'rt-1';

  @override
  Future<bool> validateDropboxToken(String clientId, String refreshToken) async =>
      true;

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
    lastCompactedFlag = compactedSinceLastSync;
    return true;
  }
}

class _CountingDropboxService extends DropboxService {
  int syncCount = 0;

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
    syncCount++;
    return true;
  }
}

StorageProvider _makeProvider({
  DropboxService? dropboxService,
  FlutterSecureStorage? secureStorage,
  DateTime Function()? clock,
  InMemoryAutomergeStore? store,
}) {
  final mem = store ?? InMemoryAutomergeStore();
  return StorageProvider(
    okrStorage: OkrStorage(store: mem),
    pomodoroStorage: PomodoroStorage(store: mem),
    dropboxService: dropboxService,
    secureStorage: secureStorage,
    clock: clock,
  );
}

void main() {
  test(
      'pauseSync stops timer; resumeSync restarts 15m timer and enforces 60s foreground sync cooldown',
      () {
    SharedPreferences.setMockInitialValues(<String, Object>{});

    fakeAsync((async) {
      var now = DateTime(2026, 8, 1, 10, 0, 0);
      final service = _CountingDropboxService();
      final provider = _makeProvider(
        dropboxService: service,
        clock: () => now,
      );
      provider.dropboxClientId = 'client-1';
      provider.dropboxRefreshToken = 'rt-1';

      // First resume triggers an immediate foreground sync (1) + schedules 15m timer.
      provider.resumeSync();
      async.flushMicrotasks();
      expect(service.syncCount, 1);

      // Rapid pause + resume within 30s must NOT trigger an extra sync.
      provider.pauseSync();
      now = now.add(const Duration(seconds: 30));
      async.elapse(const Duration(seconds: 30));
      provider.resumeSync();
      async.flushMicrotasks();
      expect(service.syncCount, 1);

      // Backgrounded for 30 minutes: periodic timer cancelled -> still 1.
      provider.pauseSync();
      now = now.add(const Duration(minutes: 30));
      async.elapse(const Duration(minutes: 30));
      expect(service.syncCount, 1);

      // Foregrounded after >60s cooldown -> triggers foreground sync (2).
      provider.resumeSync();
      async.flushMicrotasks();
      expect(service.syncCount, 2);

      // Staying foregrounded for 16 minutes -> 15m periodic timer fires (3).
      now = now.add(const Duration(minutes: 16));
      async.elapse(const Duration(minutes: 16));
      expect(service.syncCount, 3);

      provider.dispose();
    });
  });

  test('dispose cancels pending 3s startup sync timer cleanly', () {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    FlutterSecureStorage.setMockInitialValues({
      'dropbox_client_id': 'client-1',
      'dropbox_refresh_token': 'rt-1',
    });

    fakeAsync((async) {
      final service = _CountingDropboxService();
      final provider = _makeProvider(dropboxService: service);

      provider.initSync();
      async.flushMicrotasks();
      provider.dispose();

      async.elapse(const Duration(seconds: 5));
      expect(service.syncCount, 0);
    });
  });

  group('Dropbox credential storage (ticket 16) and compaction flag hygiene', () {
    test('initSync migrates legacy prefs credentials into secure storage',
        () async {
      SharedPreferences.setMockInitialValues({
        'dropbox_client_id': 'legacy-client',
        'dropbox_refresh_token': 'legacy-token',
        'last_sync_time': '2026-08-01T00:00:00Z',
      });
      FlutterSecureStorage.setMockInitialValues({});

      final provider = _makeProvider();
      addTearDown(provider.dispose);
      await provider.initSync();

      expect(provider.dropboxClientId, 'legacy-client');
      expect(provider.dropboxRefreshToken, 'legacy-token');
      expect(provider.lastSyncTime, '2026-08-01T00:00:00Z');

      const secure = FlutterSecureStorage();
      expect(await secure.read(key: 'dropbox_client_id'), 'legacy-client');
      expect(await secure.read(key: 'dropbox_refresh_token'), 'legacy-token');

      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString('dropbox_client_id'), isNull);
      expect(prefs.getString('dropbox_refresh_token'), isNull);
    });

    test('initSync reads credentials from secure storage', () async {
      SharedPreferences.setMockInitialValues({});
      FlutterSecureStorage.setMockInitialValues({
        'dropbox_client_id': 'sec-client',
        'dropbox_refresh_token': 'sec-token',
      });

      final provider = _makeProvider();
      addTearDown(provider.dispose);
      await provider.initSync();

      expect(provider.dropboxClientId, 'sec-client');
      expect(provider.dropboxRefreshToken, 'sec-token');
    });

    test(
        'connectDropbox stores credentials in secure storage and clears stale compaction flag',
        () async {
      SharedPreferences.setMockInitialValues({
        kForceSyncOverwritePrefKey: '1',
      });
      FlutterSecureStorage.setMockInitialValues({});

      final service = _ConnectingDropboxService();
      final provider = _makeProvider(dropboxService: service);
      addTearDown(provider.dispose);

      final ok = await provider.connectDropbox(
        'client-1',
        'myokr://oauth/dropbox?code=abc&state=st8',
        'verifier',
        expectedState: 'st8',
      );
      expect(ok, isTrue);
      // Pre-connect compaction flag must NOT trigger overwrite on initial connect.
      expect(service.lastCompactedFlag, isFalse);

      const secure = FlutterSecureStorage();
      expect(await secure.read(key: 'dropbox_client_id'), 'client-1');
      expect(await secure.read(key: 'dropbox_refresh_token'), 'rt-1');

      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString('dropbox_client_id'), isNull);
      expect(prefs.getString('dropbox_refresh_token'), isNull);
      expect(prefs.getString(kForceSyncOverwritePrefKey), isNull);

      // Re-seed flag and verify disconnectDropbox clears both credentials and flag.
      await prefs.setString(kForceSyncOverwritePrefKey, '1');
      await provider.disconnectDropbox();
      expect(await secure.read(key: 'dropbox_client_id'), isNull);
      expect(await secure.read(key: 'dropbox_refresh_token'), isNull);
      expect(prefs.getString(kForceSyncOverwritePrefKey), isNull);
    });

    test('a failing secure write keeps the prefs copy for the next retry',
        () async {
      SharedPreferences.setMockInitialValues({
        'dropbox_client_id': 'legacy-client',
        'dropbox_refresh_token': 'legacy-token',
      });

      final provider = _makeProvider(secureStorage: _ThrowingSecureStorage());
      addTearDown(provider.dispose);
      await provider.initSync();

      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString('dropbox_client_id'), 'legacy-client');
      expect(prefs.getString('dropbox_refresh_token'), 'legacy-token');
      expect(provider.isDropboxConnected, false);
    });
  });
}
