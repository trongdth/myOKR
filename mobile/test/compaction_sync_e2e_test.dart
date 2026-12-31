import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:myokr_mobile/src/dropbox_service.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';
import 'package:myokr_mobile/src/rust/api/automerge_ops.dart';
import 'package:myokr_mobile/src/storage/automerge_store.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'helpers/ffi_test_helper.dart';

/// Minimal in-memory Dropbox HTTP transport that tracks downloads and uploads
/// of `/myokr-data.automerge` against real [DropboxService] code.
class _InMemoryDropboxClient extends http.BaseClient {
  Uint8List? cloudBytes;
  int downloadCount = 0;
  int uploadCount = 0;

  _InMemoryDropboxClient(this.cloudBytes);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.contains('/oauth2/token')) {
      return http.StreamedResponse(
        Stream.value('{"access_token":"at-e2e"}'.codeUnits),
        200,
      );
    }
    if (request.url.path.contains('/files/download')) {
      downloadCount++;
      final bytes = cloudBytes;
      if (bytes == null) {
        return http.StreamedResponse(
          Stream.value('{"error_summary":"path/not_found/."}'.codeUnits),
          409,
        );
      }
      return http.StreamedResponse(
        Stream.value(bytes),
        200,
        contentLength: bytes.length,
      );
    }
    if (request.url.path.contains('/files/upload')) {
      uploadCount++;
      cloudBytes = await request.finalize().toBytes();
      return http.StreamedResponse(Stream.value('{}'.codeUnits), 200);
    }
    return http.StreamedResponse(Stream.value('not found'.codeUnits), 404);
  }
}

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

  Future<Uint8List> seedBloatedStore(Directory dir) async {
    final seed = AutomergeStore(testDirectory: dir);
    await seed.appendTask({
      'id': 't-base',
      'title': 'Base task',
      'estimatedPomodoros': 1,
      'completedPomodoros': 0,
      'isCompleted': false,
    });
    for (var i = 0; i < 30; i++) {
      await seed.patchSettingsFields({'focusDuration': 20 + (i % 20)});
    }
    final bytes = await File('${dir.path}/$kAutomergeFileName').readAsBytes();
    await seed.dispose();
    return bytes;
  }

  StorageProvider makeWiredProvider(
    Directory dir,
    AutomergeStore store,
    DropboxService dropboxService,
  ) {
    final okr = OkrStorage(testDirectory: dir, store: store);
    final pomo = PomodoroStorage(testDirectory: dir, store: store);
    final provider = StorageProvider(
      okrStorage: okr,
      pomodoroStorage: pomo,
      dropboxService: dropboxService,
    );
    provider.dropboxClientId = 'client-e2e';
    provider.dropboxRefreshToken = 'rt-e2e';
    addTearDown(provider.dispose);
    return provider;
  }

  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    FlutterSecureStorage.setMockInitialValues(<String, String>{});
  });

  test(
      'E2E compaction handoff: real SharedPreferences flag triggers pre-compaction overwrite once and clears flag',
      () async {
    final dir = await makeTempDir('e2e_compact_handoff_');
    final preCompactBytes = await seedBloatedStore(dir);

    final cloud = _InMemoryDropboxClient(preCompactBytes);
    final store = AutomergeStore(
      testDirectory: dir,
      compactionThresholdBytes: 100, // force compaction on init
    );
    addTearDown(store.dispose);

    final provider = makeWiredProvider(
      dir,
      store,
      DropboxService(client: cloud),
    );

    final ok = await provider.syncData();
    expect(ok, isTrue);
    expect(cloud.downloadCount, 1);
    expect(cloud.uploadCount, 1);
    expect(cloud.cloudBytes, isNotNull);
    expect(cloud.cloudBytes!.length, lessThan(preCompactBytes.length));

    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString(kForceSyncOverwritePrefKey), isNull);

    // Verify uploaded cloud doc has latest data and .bak preserved pre-compaction doc.
    final cloudHandle = await AutomergeDocHandle.loadBytes(bytes: cloud.cloudBytes!);
    addTearDown(cloudHandle.dispose);
    expect(await cloudHandle.getProperty(key: 'settings'), contains('"focusDuration":29'));
    expect(await File('${dir.path}/$kAutomergeBackupFileName').exists(), isTrue);
  });

  test(
      'E2E crash after upload before prefs.remove: surviving flag merges Desktop edits instead of overwriting',
      () async {
    final dir = await makeTempDir('e2e_compact_crash_');
    await seedBloatedStore(dir);

    // 1. Run compaction and capture compacted snapshot (as if upload returned 200 OK).
    final firstStore = AutomergeStore(
      testDirectory: dir,
      compactionThresholdBytes: 100,
    );
    final compactedBytes = await firstStore.getLocalBinary();
    await firstStore.dispose();

    // Verify real SharedPreferences recorded '1' during compaction (simulating
    // crash right after upload 200 OK before prefs.remove committed).
    final prefsBeforeRestart = await SharedPreferences.getInstance();
    expect(prefsBeforeRestart.getString(kForceSyncOverwritePrefKey), '1');

    // 2. Desktop pulls the uploaded compacted doc and adds a new task on top of it.
    final desktopHandle =
        await AutomergeDocHandle.loadBytes(bytes: compactedBytes);
    await desktopHandle.appendTask(
      taskJson:
          '{"id":"t-desktop-after-compact","title":"Desktop edit","estimatedPomodoros":2,"completedPomodoros":0,"isCompleted":false}',
    );
    final desktopCloudBytes = await desktopHandle.saveFull();
    desktopHandle.dispose();

    // 3. Mobile restarts with the stale '1' flag still in SharedPreferences.
    final cloud = _InMemoryDropboxClient(desktopCloudBytes);
    final restartedStore = AutomergeStore(testDirectory: dir);
    addTearDown(restartedStore.dispose);
    final provider = makeWiredProvider(
      dir,
      restartedStore,
      DropboxService(client: cloud),
    );

    final ok = await provider.syncData();
    expect(ok, isTrue);
    expect(cloud.downloadCount, 1);
    expect(cloud.uploadCount, 1);

    // Desktop edit MUST survive in both local UI state and uploaded cloud doc!
    expect(
      provider.tasks.any((t) => t['id'] == 't-desktop-after-compact'),
      isTrue,
      reason: 'stale compaction flag must not overwrite Desktop edits',
    );
    final verifyCloud =
        await AutomergeDocHandle.loadBytes(bytes: cloud.cloudBytes!);
    addTearDown(verifyCloud.dispose);
    expect(
      await verifyCloud.getProperty(key: 'tasks'),
      contains('t-desktop-after-compact'),
    );

    final prefsAfterSync = await SharedPreferences.getInstance();
    expect(prefsAfterSync.getString(kForceSyncOverwritePrefKey), isNull);
  });

  test(
      'E2E rollback with stale flag surviving: next sync merges remote edits and clears flag',
      () async {
    final dir = await makeTempDir('e2e_compact_rollback_');
    final preCompactBytes = await seedBloatedStore(dir);

    // Desktop adds a concurrent edit on top of the pre-compaction doc.
    final desktopHandle =
        await AutomergeDocHandle.loadBytes(bytes: preCompactBytes);
    await desktopHandle.appendTask(
      taskJson:
          '{"id":"t-desktop-concurrent","title":"Concurrent desktop","estimatedPomodoros":1,"completedPomodoros":0,"isCompleted":false}',
    );
    final desktopCloudBytes = await desktopHandle.saveFull();
    desktopHandle.dispose();

    // Fail the compacted main-file write so compaction rolls back to the
    // pre-compaction doc, then simulate rollback flag-clear failing by keeping '1'.
    var failMainWriteOnce = true;
    final store = AutomergeStore(
      testDirectory: dir,
      compactionThresholdBytes: 100,
      atomicWriter: (file, bytes) async {
        if (failMainWriteOnce &&
            file.uri.pathSegments.last == kAutomergeFileName) {
          failMainWriteOnce = false;
          throw const FileSystemException('simulated disk full on compact write');
        }
        await file.writeAsBytes(bytes, flush: true);
      },
    );
    addTearDown(store.dispose);

    // Trigger init + rollback, then force the stale flag back to '1' as if
    // prefs.remove() failed during rollback.
    await store.ensureInitialized();
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(kForceSyncOverwritePrefKey, '1');

    final cloud = _InMemoryDropboxClient(desktopCloudBytes);
    final provider = makeWiredProvider(
      dir,
      store,
      DropboxService(client: cloud),
    );

    final ok = await provider.syncData();
    expect(ok, isTrue);
    expect(
      provider.tasks.any((t) => t['id'] == 't-desktop-concurrent'),
      isTrue,
      reason: 'stale flag after compaction rollback must merge, not overwrite',
    );
    expect(prefs.getString(kForceSyncOverwritePrefKey), isNull);
  });
}
