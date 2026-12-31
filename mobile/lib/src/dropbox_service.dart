import 'dart:async';
import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:flutter_web_auth_2/flutter_web_auth_2.dart';
import 'package:http/http.dart' as http;

const String kDropboxRedirectUri = 'myokr://oauth/dropbox';
const String kDropboxCallbackScheme = 'myokr';
const int kMaxSyncBytes = 50 * 1024 * 1024; // 50 MB cap
const int kMaxErrorBodyBytes = 64 * 1024; // 64 KB cap for error responses
const Duration kDropboxTimeout = Duration(seconds: 45);

/// Thrown ONLY when Dropbox authentication is permanently invalid/revoked
/// (HTTP 401 on any endpoint, or HTTP 400 with `invalid_grant` on token refresh).
/// Never thrown on transient 5xx, 429, timeouts, or network errors.
class DropboxAuthException implements Exception {
  final String message;
  final int? statusCode;

  const DropboxAuthException(this.message, {this.statusCode});

  @override
  String toString() => 'DropboxAuthException($statusCode): $message';
}

/// Thrown on transient, HTTP, cap, or sync protocol failures that should NOT
/// disconnect the user's Dropbox account.
class DropboxSyncException implements Exception {
  final String message;
  final int? statusCode;

  const DropboxSyncException(this.message, {this.statusCode});

  @override
  String toString() => 'DropboxSyncException($statusCode): $message';
}

typedef WebAuthLauncher = Future<String> Function(
  String url,
  String callbackUrlScheme,
);

/// Parses an OAuth authorization callback:
/// - Custom scheme or HTTPS redirect URL (`myokr://oauth/dropbox?code=...&state=...`)
/// - Query string (`code=...&state=...` or `?code=...&state=...`)
/// - Bare authorization code (`state: null`)
/// Also extracts OAuth error parameters (`error`, `error_description`).
({String code, String? state, String? error, String? errorDescription})
    parseAuthResponse(String raw) {
  final text = raw.trim();
  if (text.isEmpty) {
    return (code: '', state: null, error: null, errorDescription: null);
  }

  final uri = Uri.tryParse(text);
  if (uri != null && uri.hasScheme && text.contains('://')) {
    final params = uri.queryParameters;
    return (
      code: params['code'] ?? '',
      state: params['state'],
      error: params['error'],
      errorDescription: params['error_description'],
    );
  }

  if (RegExp(r'(^|[?&])(code|state|error)=').hasMatch(text)) {
    try {
      final qIdx = text.indexOf('?');
      final query = qIdx >= 0 ? text.substring(qIdx + 1) : text;
      final params = Uri.splitQueryString(query);
      return (
        code: params['code'] ?? '',
        state: params['state'],
        error: params['error'],
        errorDescription: params['error_description'],
      );
    } on FormatException {
      return (code: '', state: null, error: null, errorDescription: null);
    }
  }

  return (code: text, state: null, error: null, errorDescription: null);
}

bool _constantTimeEquals(String a, String b) {
  final aBytes = utf8.encode(a);
  final bBytes = utf8.encode(b);
  if (aBytes.length != bBytes.length) return false;
  var diff = 0;
  for (var i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff == 0;
}

class DropboxService {
  final http.Client _client;
  final WebAuthLauncher _webAuthLauncher;
  final Duration timeout;

  DropboxService({
    http.Client? client,
    WebAuthLauncher? webAuthLauncher,
    this.timeout = kDropboxTimeout,
  })  : _client = client ?? http.Client(),
        _webAuthLauncher = webAuthLauncher ?? _defaultWebAuthLauncher;

  static Future<String> _defaultWebAuthLauncher(
    String url,
    String callbackUrlScheme,
  ) {
    return FlutterWebAuth2.authenticate(
      url: url,
      callbackUrlScheme: callbackUrlScheme,
      options: const FlutterWebAuth2Options(preferEphemeral: false),
    );
  }

  /// Releases the underlying HTTP client (connection pool + sockets).
  void close() => _client.close();

  String _randomToken() {
    final rand = Random.secure();
    final values = List<int>.generate(32, (_) => rand.nextInt(256));
    return base64UrlEncode(values).replaceAll('=', '');
  }

  /// Generates a PKCE code verifier/challenge plus a CSRF [state] token and
  /// Dropbox authorize URL with `redirect_uri=myokr://oauth/dropbox`.
  /// Returns `(codeVerifier, state, url)`.
  (String, String, String) getDropboxAuthUrl(String clientId) {
    final trimmedId = clientId.trim();
    if (trimmedId.isEmpty) {
      throw ArgumentError.value(clientId, 'clientId', 'must not be empty');
    }

    final codeVerifier = _randomToken();
    final state = _randomToken();

    final bytes = utf8.encode(codeVerifier);
    final digest = sha256.convert(bytes);
    final codeChallenge = base64UrlEncode(digest.bytes).replaceAll('=', '');

    final url = Uri.https('www.dropbox.com', '/oauth2/authorize', {
      'client_id': trimmedId,
      'response_type': 'code',
      'token_access_type': 'offline',
      'redirect_uri': kDropboxRedirectUri,
      'code_challenge': codeChallenge,
      'code_challenge_method': 'S256',
      'state': state,
    }).toString();

    return (codeVerifier, state, url);
  }

  static String _truncateErrorBody(String body, {int maxChars = 512}) {
    if (body.length <= maxChars) return body;
    return '${body.substring(0, maxChars)}…';
  }

  /// Launches the native system browser (`ASWebAuthenticationSession` / Chrome
  /// Custom Tabs) and returns `(codeVerifier, expectedState, callbackUrl)`.
  Future<(String, String, String)> authorizeWithBrowser(String clientId) async {
    final (codeVerifier, state, url) = getDropboxAuthUrl(clientId);
    final callbackUrl = await _webAuthLauncher(url, kDropboxCallbackScheme);
    final parsedUri = Uri.tryParse(callbackUrl);
    if (parsedUri == null ||
        parsedUri.scheme != kDropboxCallbackScheme ||
        parsedUri.host != 'oauth' ||
        parsedUri.path != '/dropbox') {
      throw const DropboxSyncException(
        'Unexpected OAuth callback URI returned from browser.',
      );
    }
    return (codeVerifier, state, callbackUrl);
  }

  /// Exchanges the authorization code for a refresh token. Rejects the exchange
  /// without network I/O if [expectedState] or [returnedState] is empty or mismatched.
  Future<String> exchangeDropboxCode(
    String clientId,
    String code,
    String codeVerifier, {
    required String expectedState,
    required String returnedState,
  }) async {
    if (expectedState.isEmpty ||
        returnedState.isEmpty ||
        !_constantTimeEquals(returnedState, expectedState)) {
      throw const DropboxSyncException(
        'OAuth state mismatch — authorization rejected',
      );
    }

    final response = await _client.post(
      Uri.parse('https://api.dropboxapi.com/oauth2/token'),
      headers: const {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: {
        'grant_type': 'authorization_code',
        'code': code,
        'client_id': clientId.trim(),
        'code_verifier': codeVerifier,
        'redirect_uri': kDropboxRedirectUri,
      },
    ).timeout(timeout);

    if (response.statusCode == 200) {
      try {
        final decoded = jsonDecode(response.body);
        if (decoded is Map && decoded['refresh_token'] is String) {
          return decoded['refresh_token'] as String;
        }
      } catch (_) {}
      throw const DropboxSyncException(
        'Dropbox returned an invalid token exchange payload.',
        statusCode: 200,
      );
    }
    throw DropboxSyncException(
      'Failed to exchange code: ${_truncateErrorBody(response.body)}',
      statusCode: response.statusCode,
    );
  }

  /// Validates the token by fetching the current Dropbox account.
  Future<bool> validateDropboxToken(String clientId, String refreshToken) async {
    try {
      final accessToken = await _getAccessToken(clientId, refreshToken);
      final response = await _client.post(
        Uri.parse('https://api.dropboxapi.com/2/users/get_current_account'),
        headers: {
          'Authorization': 'Bearer $accessToken',
        },
      ).timeout(timeout);
      return response.statusCode == 200;
    } catch (_) {
      return false;
    }
  }

  Future<String> _getAccessToken(String clientId, String refreshToken) async {
    final response = await _client.post(
      Uri.parse('https://api.dropboxapi.com/oauth2/token'),
      headers: const {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: {
        'grant_type': 'refresh_token',
        'refresh_token': refreshToken,
        'client_id': clientId.trim(),
      },
    ).timeout(timeout);

    if (response.statusCode == 200) {
      try {
        final decoded = jsonDecode(response.body);
        if (decoded is Map && decoded['access_token'] is String) {
          return decoded['access_token'] as String;
        }
      } catch (_) {}
      throw const DropboxSyncException(
        'Dropbox returned an invalid access token payload.',
        statusCode: 200,
      );
    }

    final body = response.body;
    if (response.statusCode == 401 ||
        (response.statusCode == 400 && body.contains('invalid_grant'))) {
      throw DropboxAuthException(
        'Dropbox authorization expired or revoked (${response.statusCode}).',
        statusCode: response.statusCode,
      );
    }

    throw DropboxSyncException(
      'Failed to refresh access token (${response.statusCode}): ${_truncateErrorBody(body)}',
      statusCode: response.statusCode,
    );
  }

  static void _drainAndCancel(Stream<List<int>> stream) {
    final sub = stream.listen((_) {}, onError: (_) {});
    unawaited(sub.cancel().catchError((_) {}));
  }

  static Future<Uint8List> _readBoundedStream(
    Stream<List<int>> stream, {
    required int maxBytes,
    required Duration timeout,
    bool truncateOnOverflow = false,
  }) {
    final completer = Completer<Uint8List>();
    final builder = BytesBuilder(copy: false);
    var totalBytes = 0;
    StreamSubscription<List<int>>? sub;
    var cancelRequested = false;
    Timer? timer;

    void cancelSub() {
      cancelRequested = true;
      final active = sub;
      if (active != null) {
        unawaited(active.cancel().catchError((_) {}));
      }
    }

    void finishOk() {
      timer?.cancel();
      if (!completer.isCompleted) {
        completer.complete(builder.takeBytes());
      }
    }

    void finishErr(Object error, [StackTrace? st]) {
      timer?.cancel();
      builder.clear();
      if (!completer.isCompleted) {
        completer.completeError(error, st);
      }
    }

    sub = stream.listen(
      (chunk) {
        if (completer.isCompleted) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          if (truncateOnOverflow) {
            final keep = maxBytes - (totalBytes - chunk.length);
            if (keep > 0) {
              builder.add(chunk.sublist(0, keep));
            }
            cancelSub();
            finishOk();
          } else {
            cancelSub();
            finishErr(
              DropboxSyncException(
                'Sync aborted: remote document exceeds ${maxBytes ~/ (1024 * 1024)}MB cap',
                statusCode: 200,
              ),
            );
          }
          return;
        }
        builder.add(chunk);
      },
      onDone: finishOk,
      onError: (Object err, StackTrace st) {
        timer?.cancel();
        finishErr(err, st);
      },
      cancelOnError: true,
    );

    if (cancelRequested) {
      unawaited(sub.cancel().catchError((_) {}));
    }
    if (!completer.isCompleted) {
      timer = Timer(timeout, () {
        if (completer.isCompleted) return;
        cancelSub();
        finishErr(TimeoutException('Dropbox download stream timed out', timeout));
      });
    }

    return completer.future;
  }

  static bool _isPathNotFound409(String body) {
    try {
      final decoded = jsonDecode(body);
      if (decoded is Map) {
        final summary = decoded['error_summary'];
        if (summary is String && summary.contains('path/not_found')) {
          return true;
        }
        final error = decoded['error'];
        if (error is String && error.contains('path/not_found')) {
          return true;
        }
        if (error is Map) {
          final path = error['path'];
          if (path is Map && path['.tag'] == 'not_found') {
            return true;
          }
        }
      }
    } catch (_) {}
    return body.contains('path/not_found');
  }

  /// Downloads `/myokr-data.automerge` via a streamed response enforcing the
  /// 50 MB cap upfront and mid-stream under a single end-to-end [timeout].
  /// Returns `null` ONLY on HTTP `409` with `path/not_found`.
  Future<Uint8List?> downloadFromDropbox(
    String clientId,
    String refreshToken, {
    String? accessToken,
  }) async {
    final token = accessToken ?? await _getAccessToken(clientId, refreshToken);
    final sw = Stopwatch()..start();

    // Note: path '/myokr-data.automerge' is pure 7-bit ASCII as required by
    // Dropbox-API-Arg header rules (non-ASCII paths would require \uXXXX escapes).
    final request = http.Request(
      'POST',
      Uri.parse('https://content.dropboxapi.com/2/files/download'),
    )
      ..headers['Authorization'] = 'Bearer $token'
      ..headers['Dropbox-API-Arg'] = jsonEncode({'path': '/myokr-data.automerge'});

    final response = await _client.send(request).timeout(timeout);
    final remaining = timeout - sw.elapsed;
    final bodyTimeout = remaining.isNegative || remaining == Duration.zero
        ? const Duration(milliseconds: 1)
        : remaining;

    if (response.statusCode == 200) {
      final contentLen = response.contentLength;
      if (contentLen != null && contentLen > kMaxSyncBytes) {
        _drainAndCancel(response.stream);
        throw DropboxSyncException(
          'Sync aborted: remote document ($contentLen bytes) exceeds 50MB cap',
          statusCode: 200,
        );
      }
      return _readBoundedStream(
        response.stream,
        maxBytes: kMaxSyncBytes,
        timeout: bodyTimeout,
      );
    }

    if (response.statusCode == 401) {
      _drainAndCancel(response.stream);
      throw const DropboxAuthException(
        'Dropbox download unauthorized (401).',
        statusCode: 401,
      );
    }

    final errorBytes = await _readBoundedStream(
      response.stream,
      maxBytes: kMaxErrorBodyBytes,
      timeout: bodyTimeout,
      truncateOnOverflow: true,
    );
    final errorBody = utf8.decode(errorBytes, allowMalformed: true);

    if (response.statusCode == 409 && _isPathNotFound409(errorBody)) {
      return null;
    }

    throw DropboxSyncException(
      'Download failed with status ${response.statusCode}: $errorBody',
      statusCode: response.statusCode,
    );
  }

  /// Uploads the Automerge binary file to Dropbox. Refuses empty (0-byte) uploads.
  Future<void> uploadToDropbox(
    String clientId,
    String refreshToken,
    List<int> binary, {
    String? accessToken,
  }) async {
    if (binary.isEmpty) {
      throw const DropboxSyncException(
        'Refusing to upload empty Automerge document to Dropbox.',
      );
    }
    final token = accessToken ?? await _getAccessToken(clientId, refreshToken);
    final response = await _client.post(
      Uri.parse('https://content.dropboxapi.com/2/files/upload'),
      headers: {
        'Authorization': 'Bearer $token',
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': jsonEncode({
          'path': '/myokr-data.automerge',
          'mode': 'overwrite',
          'autorename': false,
          'mute': false,
          'strict_conflict': false,
        }),
      },
      body: binary,
    ).timeout(timeout);

    if (response.statusCode == 401) {
      throw const DropboxAuthException(
        'Dropbox upload unauthorized (401).',
        statusCode: 401,
      );
    }
    if (response.statusCode != 200) {
      throw DropboxSyncException(
        'Upload failed with status ${response.statusCode}: ${_truncateErrorBody(response.body)}',
        statusCode: response.statusCode,
      );
    }
  }

  /// Performs full synchronization with Dropbox:
  /// 1. Reads local binary (guaranteed initialized/compacted)
  /// 2. Downloads remote file (unless [forceUpload], or [compactedSinceLastSync]
  ///    without a [sharesHistoryWithRemote] check)
  /// 3. When [compactedSinceLastSync] and [sharesHistoryWithRemote] is provided:
  ///    verifies whether remote still predates compaction (`!shared`); if remote
  ///    already shares history (stale flag from crash/rollback), merges instead
  ///    of overwriting remote edits.
  /// 4. Uploads non-empty resulting binary (skips upload cleanly on fresh install + empty cloud)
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
    if (clientId.trim().isEmpty || refreshToken.isEmpty) return false;

    Uint8List finalBinary = await getLocalBinary();

    if ((forceUpload || compactedSinceLastSync) && finalBinary.isEmpty) {
      throw const DropboxSyncException(
        'Cannot overwrite cloud data: no local document exists yet.',
      );
    }

    // Acquire one access token for the whole sync cycle.
    final accessToken = await _getAccessToken(clientId, refreshToken);

    if (!forceUpload &&
        (!compactedSinceLastSync || sharesHistoryWithRemote != null)) {
      final remoteBinary = await downloadFromDropbox(
        clientId,
        refreshToken,
        accessToken: accessToken,
      );
      if (remoteBinary != null) {
        if (compactedSinceLastSync && sharesHistoryWithRemote != null) {
          final shared = await sharesHistoryWithRemote(remoteBinary);
          if (shared) {
            // Stale compaction flag (compacted doc already landed on cloud, or
            // compaction rolled back): merge normally so remote edits survive.
            finalBinary = await mergeExternalBinary(remoteBinary);
          } else {
            // Confirmed pre-compaction remote: skip merge and re-read latest
            // local binary in case an edit landed while downloading.
            finalBinary = await getLocalBinary();
          }
        } else {
          // Pass even 0-byte HTTP 200 payloads to mergeExternalBinary so Rust
          // rejects corrupt empty cloud files with REMOTE_CORRUPT instead of
          // silently treating them like 409 path/not_found.
          finalBinary = await mergeExternalBinary(remoteBinary);
        }
      } else {
        // Re-read local in case an edit occurred while download was in flight.
        finalBinary = await getLocalBinary();
        if (finalBinary.isEmpty) {
          // Fresh install & no cloud file yet: do NOT upload a corrupt 0-byte file.
          return true;
        }
      }
    }

    await uploadToDropbox(
      clientId,
      refreshToken,
      finalBinary,
      accessToken: accessToken,
    );
    return true;
  }
}
