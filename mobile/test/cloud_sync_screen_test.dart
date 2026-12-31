import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/dropbox_service.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';
import 'package:myokr_mobile/src/screens/cloud_sync_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher_platform_interface/link.dart';
import 'package:url_launcher_platform_interface/method_channel_url_launcher.dart';
import 'package:url_launcher_platform_interface/url_launcher_platform_interface.dart';

import 'helpers/ffi_test_helper.dart';

class _FakeUrlLauncher extends UrlLauncherPlatform {
  _FakeUrlLauncher({this.launchThrows = false});

  final bool launchThrows;

  @override
  LinkDelegate? get linkDelegate => null;

  @override
  Future<bool> canLaunch(String url) async => true;

  @override
  Future<bool> launchUrl(String url, LaunchOptions options) async {
    if (launchThrows) {
      throw Exception('no browser handler on this platform');
    }
    return true;
  }
}

class _FakeDropboxService extends DropboxService {
  _FakeDropboxService({super.webAuthLauncher});

  bool forceUploadCalled = false;

  @override
  (String, String, String) getDropboxAuthUrl(String clientId) {
    return (
      'verifier-1',
      'state-1',
      'https://www.dropbox.com/oauth2/authorize?client_id=$clientId&state=state-1&redirect_uri=$kDropboxRedirectUri',
    );
  }

  @override
  Future<String> exchangeDropboxCode(
    String clientId,
    String code,
    String codeVerifier, {
    required String expectedState,
    required String returnedState,
  }) async =>
      'rt-mock-1';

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
    if (forceUpload) forceUploadCalled = true;
    return true;
  }
}

StorageProvider _makeProvider(_FakeDropboxService service) {
  final store = InMemoryAutomergeStore(hasPersistedDoc: true);
  return StorageProvider(
    okrStorage: OkrStorage(store: store),
    pomodoroStorage: PomodoroStorage(store: store),
    dropboxService: service,
  )..isLoading = false;
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    FlutterSecureStorage.setMockInitialValues(<String, String>{});
  });

  testWidgets('1-tap Connect with Dropbox succeeds end-to-end', (tester) async {
    final service = _FakeDropboxService(
      webAuthLauncher: (url, scheme) async {
        expect(scheme, kDropboxCallbackScheme);
        return 'myokr://oauth/dropbox?code=auth123&state=state-1';
      },
    );
    final provider = _makeProvider(service);
    addTearDown(provider.dispose);

    await tester.pumpWidget(
      MaterialApp(home: CloudSyncScreen(provider: provider)),
    );
    await tester.enterText(find.byType(TextField).first, 'my-app-key');
    final connectBtn = find.text('Connect with Dropbox');
    await tester.ensureVisible(connectBtn);
    await tester.pumpAndSettle();
    await tester.tap(connectBtn);
    await tester.pumpAndSettle();

    expect(provider.isDropboxConnected, isTrue);
    expect(find.text('Dropbox Connected'), findsOneWidget);
    expect(find.text('Successfully connected to Dropbox!'), findsOneWidget);

    // Cancel the 15-minute periodic sync timer before testWidgets invariant check.
    provider.pauseSync();
  });

  testWidgets('1-tap cancel (PlatformException CANCELED) stays quiet without error banner',
      (tester) async {
    final service = _FakeDropboxService(
      webAuthLauncher: (url, scheme) async =>
          throw PlatformException(code: 'CANCELED'),
    );
    final provider = _makeProvider(service);
    addTearDown(provider.dispose);

    await tester.pumpWidget(
      MaterialApp(home: CloudSyncScreen(provider: provider)),
    );
    await tester.enterText(find.byType(TextField).first, 'my-app-key');
    final connectBtn = find.text('Connect with Dropbox');
    await tester.ensureVisible(connectBtn);
    await tester.pumpAndSettle();
    await tester.tap(connectBtn);
    await tester.pumpAndSettle();

    expect(provider.isDropboxConnected, isFalse);
    expect(provider.syncError, isNull);
  });

  testWidgets('1-tap OAuth error=access_denied displays clear error banner',
      (tester) async {
    final service = _FakeDropboxService(
      webAuthLauncher: (url, scheme) async =>
          'myokr://oauth/dropbox?error=access_denied&error_description=User+cancelled',
    );
    final provider = _makeProvider(service);
    addTearDown(provider.dispose);

    await tester.pumpWidget(
      MaterialApp(home: CloudSyncScreen(provider: provider)),
    );
    await tester.enterText(find.byType(TextField).first, 'my-app-key');
    final connectBtn = find.text('Connect with Dropbox');
    await tester.ensureVisible(connectBtn);
    await tester.pumpAndSettle();
    await tester.tap(connectBtn);
    await tester.pumpAndSettle();

    expect(provider.isDropboxConnected, isFalse);
    expect(find.textContaining('Dropbox authorization denied'), findsOneWidget);
  });

  testWidgets(
      'collapsible manual fallback handles launchUrl failure and Change App Key unlock',
      (tester) async {
    UrlLauncherPlatform.instance = _FakeUrlLauncher(launchThrows: true);
    addTearDown(
      () => UrlLauncherPlatform.instance = MethodChannelUrlLauncher(),
    );

    final service = _FakeDropboxService();
    final provider = _makeProvider(service)..dropboxClientId = 'client-1';
    addTearDown(provider.dispose);

    await tester.pumpWidget(
      MaterialApp(home: CloudSyncScreen(provider: provider)),
    );
    await tester.pump();

    // Expand manual fallback accordion.
    await tester.ensureVisible(
      find.text('Having trouble? Paste authorization URL manually'),
    );
    await tester.tap(
      find.text('Having trouble? Paste authorization URL manually'),
    );
    await tester.pumpAndSettle();

    await tester.ensureVisible(find.text('Get Authorization Link'));
    await tester.tap(find.text('Get Authorization Link'));
    await tester.pumpAndSettle();
    expect(find.text('Step 2: Authorize App'), findsOneWidget);
    expect(find.text('Change App Key'), findsOneWidget);

    await tester.ensureVisible(find.text('Open Authorization Page'));
    await tester.tap(find.text('Open Authorization Page'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Could not open browser'), findsOneWidget);

    // Change App Key unlocks the App Key field and resets manual auth state.
    await tester.ensureVisible(find.text('Change App Key'));
    await tester.tap(find.text('Change App Key'));
    await tester.pumpAndSettle();
    expect(find.text('Step 2: Authorize App'), findsNothing);
  });

  testWidgets('Overwrite Cloud Data is gated by canForceOverwrite and requires confirmation',
      (tester) async {
    final service = _FakeDropboxService();
    final provider = _makeProvider(service)
      ..dropboxClientId = 'client-1'
      ..dropboxRefreshToken = 'rt-1'
      ..syncError = 'Remote file is corrupt'
      ..canForceOverwrite = false;
    addTearDown(provider.dispose);

    await tester.pumpWidget(
      MaterialApp(home: CloudSyncScreen(provider: provider)),
    );
    await tester.pump();

    // Hidden when canForceOverwrite is false even if syncError mentions corrupt.
    expect(find.text('Overwrite Cloud Data'), findsNothing);

    provider.canForceOverwrite = true;
    provider.notifyListeners();
    await tester.pumpAndSettle();

    expect(find.text('Overwrite Cloud Data'), findsOneWidget);
    await tester.tap(find.text('Overwrite Cloud Data'));
    await tester.pumpAndSettle();

    expect(find.text('Overwrite Cloud Data?'), findsOneWidget);
    expect(service.forceUploadCalled, isFalse);

    await tester.tap(find.text('Overwrite Cloud'));
    await tester.pumpAndSettle();
    expect(service.forceUploadCalled, isTrue);
  });
}
