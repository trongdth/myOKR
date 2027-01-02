import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:myokr_mobile/src/dropbox_service.dart';

class _StreamingFakeClient extends http.BaseClient {
  final Future<http.StreamedResponse> Function(http.BaseRequest request) handler;

  _StreamingFakeClient(this.handler);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) =>
      handler(request);
}

void main() {
  group('getDropboxAuthUrl', () {
    test('includes redirect_uri=myokr://oauth/dropbox and random state', () {
      final service = DropboxService(
        client: MockClient((_) async => http.Response('', 200)),
      );
      final (verifier, state, url) = service.getDropboxAuthUrl('client-1');

      expect(state, isNotEmpty);
      expect(url, contains('state=$state'));
      expect(
        Uri.parse(url).queryParameters['redirect_uri'],
        kDropboxRedirectUri,
      );
      expect(state, isNot(equals(verifier)));
    });
  });

  group('parseAuthResponse', () {
    test('bare code has no state or error', () {
      final parsed = parseAuthResponse('abc123');
      expect(parsed.code, 'abc123');
      expect(parsed.state, isNull);
      expect(parsed.error, isNull);
    });

    test('query string yields code and state', () {
      final parsed = parseAuthResponse('code=XyZ&state=St8');
      expect(parsed.code, 'XyZ');
      expect(parsed.state, 'St8');
      expect(parsed.error, isNull);
    });

    test('custom scheme myokr:// redirect URL yields code and state', () {
      final parsed = parseAuthResponse(
        'myokr://oauth/dropbox?code=CODE_MOBILE&state=STATE_MOBILE',
      );
      expect(parsed.code, 'CODE_MOBILE');
      expect(parsed.state, 'STATE_MOBILE');
      expect(parsed.error, isNull);
    });

    test('extracts OAuth error and error_description', () {
      final parsed = parseAuthResponse(
        'myokr://oauth/dropbox?error=access_denied&error_description=User+denied',
      );
      expect(parsed.error, 'access_denied');
      expect(parsed.errorDescription, 'User denied');
      expect(parsed.code, isEmpty);
    });
  });

  group('authorizeWithBrowser', () {
    test('passes custom scheme and returns verifier, state, callbackUrl',
        () async {
      String? seenScheme;
      String? seenUrl;
      final service = DropboxService(
        client: MockClient((_) async => http.Response('', 200)),
        webAuthLauncher: (url, scheme) async {
          seenUrl = url;
          seenScheme = scheme;
          final st = Uri.parse(url).queryParameters['state'];
          return 'myokr://oauth/dropbox?code=ok123&state=$st';
        },
      );

      final (verifier, state, callbackUrl) =
          await service.authorizeWithBrowser('client-1');
      expect(seenScheme, kDropboxCallbackScheme);
      expect(seenUrl, contains('redirect_uri='));
      expect(verifier, isNotEmpty);
      expect(state, isNotEmpty);
      expect(callbackUrl, contains('code=ok123'));
    });

    test('rejects callback with unexpected scheme', () async {
      final service = DropboxService(
        client: MockClient((_) async => http.Response('', 200)),
        webAuthLauncher: (url, scheme) async => 'https://evil.example/?code=x',
      );

      await expectLater(
        service.authorizeWithBrowser('client-1'),
        throwsA(isA<DropboxSyncException>()),
      );
    });
  });

  group('exchangeDropboxCode', () {
    test('rejects a state mismatch without calling the API', () async {
      var apiCalls = 0;
      final service = DropboxService(
        client: MockClient((_) async {
          apiCalls++;
          return http.Response('{"refresh_token": "tok"}', 200);
        }),
      );

      await expectLater(
        service.exchangeDropboxCode(
          'c',
          'code',
          'verifier',
          expectedState: 'expected',
          returnedState: 'attacker',
        ),
        throwsA(isA<DropboxSyncException>()),
      );
      expect(apiCalls, 0);
    });

    test('sends redirect_uri=myokr://oauth/dropbox when exchanging code',
        () async {
      Map<String, String>? sentFields;
      final service = DropboxService(
        client: MockClient((request) async {
          sentFields = request.bodyFields;
          return http.Response('{"refresh_token": "rt-1"}', 200);
        }),
      );

      final token = await service.exchangeDropboxCode(
        'c',
        'code',
        'verifier',
        expectedState: 'st8',
        returnedState: 'st8',
      );
      expect(token, 'rt-1');
      expect(sentFields?['redirect_uri'], kDropboxRedirectUri);
    });
  });

  group('download, upload, caps, and error classification', () {
    test('downloadFromDropbox aborts upfront when Content-Length exceeds 50MB',
        () async {
      final controller = StreamController<List<int>>();
      var cancelled = false;
      controller.onCancel = () => cancelled = true;

      final service = DropboxService(
        client: _StreamingFakeClient((request) async {
          if (request.url.path.contains('/oauth2/token')) {
            return http.StreamedResponse(
              Stream.value('{"access_token":"at-1"}'.codeUnits),
              200,
            );
          }
          return http.StreamedResponse(
            controller.stream,
            200,
            contentLength: kMaxSyncBytes + 1,
          );
        }),
      );

      await expectLater(
        service.downloadFromDropbox('c', 'rt'),
        throwsA(isA<DropboxSyncException>()),
      );
      await Future<void>.delayed(Duration.zero);
      expect(cancelled, isTrue);
    });

    test('downloadFromDropbox aborts mid-stream when chunked body exceeds 50MB',
        () async {
      var cancelled = false;
      final controller = StreamController<List<int>>(
        onCancel: () => cancelled = true,
      );
      final service = DropboxService(
        client: _StreamingFakeClient((request) async {
          if (request.url.path.contains('/oauth2/token')) {
            return http.StreamedResponse(
              Stream.value('{"access_token":"at-1"}'.codeUnits),
              200,
            );
          }
          // Chunked response with unknown contentLength (null).
          Future<void>.microtask(() {
            final bigChunk = Uint8List(10 * 1024 * 1024); // 10 MB
            for (var i = 0; i < 6; i++) {
              if (!controller.isClosed && !cancelled) {
                controller.add(bigChunk);
              }
            }
          });
          return http.StreamedResponse(controller.stream, 200);
        }),
      );

      await expectLater(
        service.downloadFromDropbox('c', 'rt'),
        throwsA(isA<DropboxSyncException>()),
      );
      await Future<void>.delayed(Duration.zero);
      expect(cancelled, isTrue);
    });

    test('downloadFromDropbox enforces end-to-end timeout on stalled body',
        () async {
      final stalled = StreamController<List<int>>();
      addTearDown(stalled.close);

      final service = DropboxService(
        timeout: const Duration(milliseconds: 50),
        client: _StreamingFakeClient((request) async {
          if (request.url.path.contains('/oauth2/token')) {
            return http.StreamedResponse(
              Stream.value('{"access_token":"at-1"}'.codeUnits),
              200,
            );
          }
          return http.StreamedResponse(stalled.stream, 200);
        }),
      );

      await expectLater(
        service.downloadFromDropbox('c', 'rt'),
        throwsA(isA<TimeoutException>()),
      );
    });

    test('409 non-path/not_found throws DropboxSyncException (not null)',
        () async {
      final service = DropboxService(
        client: _StreamingFakeClient((request) async {
          if (request.url.path.contains('/oauth2/token')) {
            return http.StreamedResponse(
              Stream.value('{"access_token":"at-1"}'.codeUnits),
              200,
            );
          }
          return http.StreamedResponse(
            Stream.value('{"error_summary":"path/restricted_content/."}'.codeUnits),
            409,
          );
        }),
      );

      await expectLater(
        service.downloadFromDropbox('c', 'rt'),
        throwsA(isA<DropboxSyncException>()),
      );
    });

    test('401 and 400 invalid_grant throw DropboxAuthException, while 5xx/429 throw DropboxSyncException',
        () async {
      DropboxService makeTokenStatusService(int status, String body) =>
          DropboxService(
            client: MockClient((_) async => http.Response(body, status)),
          );

      await expectLater(
        makeTokenStatusService(401, 'unauthorized')
            .uploadToDropbox('c', 'rt', [1, 2, 3]),
        throwsA(isA<DropboxAuthException>()),
      );
      await expectLater(
        makeTokenStatusService(400, '{"error":"invalid_grant"}')
            .uploadToDropbox('c', 'rt', [1, 2, 3]),
        throwsA(isA<DropboxAuthException>()),
      );
      await expectLater(
        makeTokenStatusService(503, 'service unavailable')
            .uploadToDropbox('c', 'rt', [1, 2, 3]),
        throwsA(isA<DropboxSyncException>()),
      );
      await expectLater(
        makeTokenStatusService(429, 'rate limited')
            .uploadToDropbox('c', 'rt', [1, 2, 3]),
        throwsA(isA<DropboxSyncException>()),
      );
    });

    test('uploadToDropbox refuses 0-byte binary and syncWithDropbox skips upload on fresh install + empty cloud',
        () async {
      var uploadCalls = 0;
      final service = DropboxService(
        client: _StreamingFakeClient((request) async {
          if (request.url.path.contains('/oauth2/token')) {
            return http.StreamedResponse(
              Stream.value('{"access_token":"at-1"}'.codeUnits),
              200,
            );
          }
          if (request.url.path.contains('/files/download')) {
            return http.StreamedResponse(
              Stream.value('{"error_summary":"path/not_found/."}'.codeUnits),
              409,
            );
          }
          uploadCalls++;
          return http.StreamedResponse(Stream.value('{}'.codeUnits), 200);
        }),
      );

      await expectLater(
        service.uploadToDropbox('c', 'rt', const <int>[]),
        throwsA(isA<DropboxSyncException>()),
      );
      expect(uploadCalls, 0);

      final synced = await service.syncWithDropbox(
        clientId: 'c',
        refreshToken: 'rt',
        getLocalBinary: () async => Uint8List(0),
        mergeExternalBinary: (r) async => r,
      );
      expect(synced, isTrue);
      expect(uploadCalls, 0);
    });

    test('HTTP 200 empty (0-byte) remote file passes 0 bytes to mergeExternalBinary (not treated as 409)',
        () async {
      var mergeSawEmpty = false;
      final service = DropboxService(
        client: _StreamingFakeClient((request) async {
          if (request.url.path.contains('/oauth2/token')) {
            return http.StreamedResponse(
              Stream.value('{"access_token":"at-1"}'.codeUnits),
              200,
            );
          }
          return http.StreamedResponse(const Stream.empty(), 200, contentLength: 0);
        }),
      );

      await expectLater(
        service.syncWithDropbox(
          clientId: 'c',
          refreshToken: 'rt',
          getLocalBinary: () async => Uint8List.fromList([1, 2, 3]),
          mergeExternalBinary: (remote) async {
            mergeSawEmpty = remote.isEmpty;
            throw const DropboxSyncException('REMOTE_CORRUPT');
          },
        ),
        throwsA(isA<DropboxSyncException>()),
      );
      expect(mergeSawEmpty, isTrue);
    });

    test('parseAuthResponse handles scheme-less path+query string', () {
      final parsed = parseAuthResponse('oauth/dropbox?code=C1&state=S1');
      expect(parsed.code, 'C1');
      expect(parsed.state, 'S1');
    });

    test(
        'compactedSinceLastSync verifies sharesHistoryWithRemote: overwrites when false, merges when true',
        () async {
      final remotePayload = Uint8List.fromList([9, 9, 9]);
      final localPayload = Uint8List.fromList([1, 2, 3]);
      final mergedPayload = Uint8List.fromList([4, 5, 6]);

      Future<(bool downloaded, bool merged, List<int>? uploaded)> runCase({
        required bool sharedHistory,
      }) async {
        var downloaded = false;
        var merged = false;
        List<int>? uploaded;
        final service = DropboxService(
          client: _StreamingFakeClient((request) async {
            if (request.url.path.contains('/oauth2/token')) {
              return http.StreamedResponse(
                Stream.value('{"access_token":"at-1"}'.codeUnits),
                200,
              );
            }
            if (request.url.path.contains('/files/download')) {
              downloaded = true;
              return http.StreamedResponse(
                Stream.value(remotePayload),
                200,
                contentLength: remotePayload.length,
              );
            }
            uploaded = await request.finalize().toBytes();
            return http.StreamedResponse(Stream.value('{}'.codeUnits), 200);
          }),
        );

        final ok = await service.syncWithDropbox(
          clientId: 'c',
          refreshToken: 'rt',
          getLocalBinary: () async => localPayload,
          mergeExternalBinary: (remote) async {
            merged = true;
            expect(remote, remotePayload);
            return mergedPayload;
          },
          sharesHistoryWithRemote: (remote) async {
            expect(remote, remotePayload);
            return sharedHistory;
          },
          compactedSinceLastSync: true,
        );
        expect(ok, isTrue);
        return (downloaded, merged, uploaded);
      }

      // Disjoint history -> confirmed pre-compaction remote -> overwrite without merge.
      final overwriteCase = await runCase(sharedHistory: false);
      expect(overwriteCase.$1, isTrue);
      expect(overwriteCase.$2, isFalse);
      expect(overwriteCase.$3, localPayload);

      // Shared history -> stale compaction flag -> MUST merge instead of overwriting!
      final staleFlagCase = await runCase(sharedHistory: true);
      expect(staleFlagCase.$1, isTrue);
      expect(staleFlagCase.$2, isTrue);
      expect(staleFlagCase.$3, mergedPayload);
    });
  });
}
