import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:myokr_mobile/src/dropbox_service.dart';
import 'package:myokr_mobile/src/okr_normalizer.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_normalizer.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/services/focus_music.dart';
import 'package:myokr_mobile/src/storage/automerge_store.dart';
import 'package:myokr_mobile/src/task_patch.dart';
import 'package:myokr_mobile/src/today_focus.dart';
import 'package:shared_preferences/shared_preferences.dart';

const List<String> kMonthNames = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

String getMonthName(int month, int year) {
  final mName = (month >= 0 && month < 12) ? kMonthNames[month] : 'Month';
  return '$mName $year';
}

String _formatLocalDate(DateTime dt) {
  final y = dt.year.toString().padLeft(4, '0');
  final m = dt.month.toString().padLeft(2, '0');
  final d = dt.day.toString().padLeft(2, '0');
  return '$y-$m-$d';
}

/// Returns `(month0Based, year)` of the exclusive cycle holding [dt]'s
/// Monday-to-Sunday week (the month of its Sunday), matching Desktop and Rust.
(int, int) _todayCycleMonth(DateTime dt) {
  final daysToSunday = dt.weekday == DateTime.sunday ? 0 : 7 - dt.weekday;
  final sunday = DateTime.utc(dt.year, dt.month, dt.day)
      .add(Duration(days: daysToSunday));
  return (sunday.month - 1, sunday.year);
}

class StorageProvider extends ChangeNotifier {
  final OkrStorage okrStorage;
  final PomodoroStorage pomodoroStorage;
  final DropboxService dropboxService;
  final DateTime Function() _clock;
  final Duration resumeSyncCooldown;

  bool isLoading = true;

  // Sync state
  bool isSyncing = false;
  bool isAuthorizing = false;
  String? syncError;
  bool canForceOverwrite = false;
  String? lastSyncTime;
  String? dropboxClientId;
  String? dropboxRefreshToken;
  Timer? _syncTimer;
  Timer? _startupSyncTimer;
  DateTime? _lastSyncAttemptAt;
  bool _disposed = false;
  bool _isPaused = false;
  int _syncConnectionEpoch = 0;
  int? _consumedCompactionGeneration;
  bool _pendingForceFlagClear = false;
  int _loadGeneration = 0;
  int _pendingOptimisticWrites = 0;
  int _taskWriteSeq = 0;
  Future<void> _taskDiffChain = Future<void>.value();

  bool get isDropboxConnected =>
      dropboxClientId != null &&
      dropboxClientId!.isNotEmpty &&
      dropboxRefreshToken != null &&
      dropboxRefreshToken!.isNotEmpty;

  // OKR Data
  List<Map<String, dynamic>> cycles = [];
  List<Map<String, dynamic>> objectives = [];
  List<Map<String, dynamic>> keyResults = [];
  List<Map<String, dynamic>> reviews = [];
  List<Map<String, dynamic>> habits = [];
  String? walkthroughState;
  String? selectedCycleId;

  // Pomodoro Data
  Map<String, dynamic> settings = Map<String, dynamic>.from(
    PomodoroStorage.defaultSettings,
  );
  List<Map<String, dynamic>> tasks = [];
  List<Map<String, dynamic>> history = [];
  String? activeTaskId;
  String _lastPersistedTasksJson = '[]';

  FocusMusicController? focusMusic;

  // Credentials live in secure storage (Keychain/Keystore) — a refresh token
  // is a long-lived credential and must not sit in plain SharedPreferences
  // (ticket 16). lastSyncTime stays in prefs: it is not a secret.
  final FlutterSecureStorage _secureStorage;

  StorageProvider({
    required this.okrStorage,
    required this.pomodoroStorage,
    DropboxService? dropboxService,
    FlutterSecureStorage? secureStorage,
    DateTime Function()? clock,
    this.resumeSyncCooldown = const Duration(seconds: 60),
  })  : dropboxService = dropboxService ?? DropboxService(),
        _secureStorage = secureStorage ?? const FlutterSecureStorage(),
        _clock = clock ?? DateTime.now {
    assert(
      identical(okrStorage.store, pomodoroStorage.store) ||
          okrStorage.testDirectory == null ||
          pomodoroStorage.testDirectory == null ||
          okrStorage.testDirectory!.path != pomodoroStorage.testDirectory!.path,
      'OkrStorage and PomodoroStorage targeting the same directory must share one AutomergeStore.',
    );
  }

  @override
  void notifyListeners() {
    if (!_disposed) {
      super.notifyListeners();
    }
  }

  void _safeNotifyListeners() => notifyListeners();

  @override
  void dispose() {
    _disposed = true;
    _syncTimer?.cancel();
    _syncTimer = null;
    _startupSyncTimer?.cancel();
    _startupSyncTimer = null;
    dropboxService.close();
    super.dispose();
  }

  /// Starts (or restarts) the 15-minute periodic sync timer.
  void _scheduleSyncTimer() {
    _syncTimer?.cancel();
    _syncTimer = Timer.periodic(
      const Duration(minutes: 15),
      (_) => unawaited(syncData()),
    );
  }

  /// Stops both the periodic and startup sync timers while the app is
  /// backgrounded (ticket 12).
  void pauseSync() {
    _isPaused = true;
    _syncTimer?.cancel();
    _syncTimer = null;
    _startupSyncTimer?.cancel();
    _startupSyncTimer = null;
  }

  /// Restarts the periodic sync timer on foreground resume and triggers a
  /// cooldown-debounced sync (default 60s) if connected and idle.
  void resumeSync() {
    _isPaused = false;
    if (!isDropboxConnected || _disposed) return;

    _scheduleSyncTimer();

    if (isSyncing || (_startupSyncTimer?.isActive ?? false)) return;
    final now = _clock();
    final elapsed = _lastSyncAttemptAt == null
        ? resumeSyncCooldown
        : now.difference(_lastSyncAttemptAt!);
    if (elapsed >= resumeSyncCooldown) {
      unawaited(syncData());
    }
  }

  /// Flushes any queued CRDT mutations to disk within [timeout]. O(1) no-op
  /// when idle/uninitialized (never triggers FFI init during backgrounding).
  Future<bool> flushPendingWrites({
    Duration timeout = const Duration(seconds: 5),
  }) async {
    final okrFlushed = await okrStorage.flushQueue(timeout: timeout);
    if (!identical(okrStorage.store, pomodoroStorage.store)) {
      final pomoFlushed = await pomodoroStorage.flushQueue(timeout: timeout);
      return okrFlushed && pomoFlushed;
    }
    return okrFlushed;
  }

  Future<void> initSync() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      lastSyncTime = prefs.getString('last_sync_time');

      dropboxClientId = await _secureStorage.read(key: 'dropbox_client_id');
      dropboxRefreshToken =
          await _secureStorage.read(key: 'dropbox_refresh_token');

      final legacyClient = prefs.getString('dropbox_client_id');
      final legacyToken = prefs.getString('dropbox_refresh_token');
      if (legacyClient != null || legacyToken != null) {
        if (legacyClient != null && dropboxClientId == null) {
          await _secureStorage.write(
            key: 'dropbox_client_id',
            value: legacyClient,
          );
          dropboxClientId = legacyClient;
        }
        if (legacyToken != null && dropboxRefreshToken == null) {
          await _secureStorage.write(
            key: 'dropbox_refresh_token',
            value: legacyToken,
          );
          dropboxRefreshToken = legacyToken;
        }
        await prefs.remove('dropbox_client_id');
        await prefs.remove('dropbox_refresh_token');
      }

      if (isDropboxConnected && !_disposed) {
        if (!_isPaused) {
          _scheduleSyncTimer();
          _startupSyncTimer?.cancel();
          _startupSyncTimer = Timer(const Duration(seconds: 3), () {
            _startupSyncTimer = null;
            if (!_disposed && !_isPaused && isDropboxConnected) {
              unawaited(syncData());
            }
          });
        }
        _safeNotifyListeners();
      }
    } catch (_) {}
  }

  /// Launches the 1-tap native OAuth PKCE browser flow (`myokr://oauth/dropbox`)
  /// and completes token exchange + initial sync.
  Future<bool> connectDropboxWithBrowser(String clientId) async {
    if (isAuthorizing || isSyncing || _disposed) return false;
    final trimmed = clientId.trim();
    if (trimmed.isEmpty) {
      syncError = 'Please enter your Dropbox App Key first.';
      _safeNotifyListeners();
      return false;
    }

    isAuthorizing = true;
    syncError = null;
    canForceOverwrite = false;
    _safeNotifyListeners();

    try {
      final (codeVerifier, expectedState, callbackUrl) =
          await dropboxService.authorizeWithBrowser(trimmed);
      isAuthorizing = false;
      if (_disposed) return false;
      return await connectDropbox(
        trimmed,
        callbackUrl,
        codeVerifier,
        expectedState: expectedState,
      );
    } on PlatformException catch (e) {
      isAuthorizing = false;
      if (e.code.toUpperCase() == 'CANCELED') {
        syncError = null;
      } else {
        syncError = 'Dropbox sign-in failed: ${e.message ?? e.code}';
      }
      _safeNotifyListeners();
      return false;
    } catch (e) {
      isAuthorizing = false;
      syncError = 'Dropbox sign-in failed: $e';
      _safeNotifyListeners();
      return false;
    }
  }

  Future<bool> connectDropbox(
    String clientId,
    String authResponse,
    String codeVerifier, {
    required String expectedState,
  }) async {
    if (isSyncing || _disposed) return false;
    final parsed = parseAuthResponse(authResponse);
    if (parsed.error != null) {
      final desc = parsed.errorDescription;
      syncError = (desc != null && desc.isNotEmpty)
          ? 'Dropbox authorization denied: $desc'
          : 'Dropbox authorization denied (${parsed.error}).';
      _safeNotifyListeners();
      return false;
    }

    if (clientId.trim().isEmpty ||
        parsed.code.isEmpty ||
        codeVerifier.isEmpty ||
        parsed.state == null) {
      syncError =
          'Please complete the authorization step — paste the full redirect URL.';
      _safeNotifyListeners();
      return false;
    }

    isSyncing = true;
    syncError = null;
    canForceOverwrite = false;
    _safeNotifyListeners();

    try {
      final refreshToken = await dropboxService.exchangeDropboxCode(
        clientId.trim(),
        parsed.code,
        codeVerifier,
        expectedState: expectedState,
        returnedState: parsed.state!,
      );

      final isValid = await dropboxService.validateDropboxToken(
        clientId.trim(),
        refreshToken,
      );
      if (_disposed) return false;
      if (isValid) {
        await _secureStorage.write(
          key: 'dropbox_client_id',
          value: clientId.trim(),
        );
        await _secureStorage.write(
          key: 'dropbox_refresh_token',
          value: refreshToken,
        );
        try {
          final prefs = await SharedPreferences.getInstance();
          await prefs.remove('dropbox_client_id');
          await prefs.remove('dropbox_refresh_token');
          // Clear any stale pre-connect compaction flag so initial connect
          // downloads & merges/adopts instead of overwriting the cloud account.
          await _removeForceOverwriteFlag(prefs);
        } catch (e) {
          _pendingForceFlagClear = true;
          debugPrint('myOKR: non-fatal prefs cleanup failed on connect: $e');
        }

        _syncConnectionEpoch++;
        // Suppress any lingering pre-connect compaction flag in-process even if
        // prefs.remove above returned false or threw.
        _consumedCompactionGeneration = okrStorage.compactionGeneration;
        dropboxClientId = clientId.trim();
        dropboxRefreshToken = refreshToken;

        if (!_disposed && !_isPaused) {
          _scheduleSyncTimer();
        }

        isSyncing = false;
        _safeNotifyListeners();

        await syncData(allowCompactionOverwrite: false);
        return isDropboxConnected;
      } else {
        syncError = 'Failed to validate the connection. Please try again.';
      }
    } catch (e) {
      syncError = 'Error validating authorization code: $e';
    }

    isSyncing = false;
    _safeNotifyListeners();
    return false;
  }

  Future<void> disconnectDropbox() async {
    _syncConnectionEpoch++;
    _syncTimer?.cancel();
    _syncTimer = null;
    _startupSyncTimer?.cancel();
    _startupSyncTimer = null;

    try {
      await _secureStorage.delete(key: 'dropbox_client_id');
      await _secureStorage.delete(key: 'dropbox_refresh_token');
    } catch (e) {
      debugPrint('myOKR: secure storage delete failed on disconnect: $e');
    }
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.remove('dropbox_client_id');
      await prefs.remove('dropbox_refresh_token');
      await _removeForceOverwriteFlag(prefs);
    } catch (e) {
      _pendingForceFlagClear = true;
      debugPrint('myOKR: non-fatal prefs cleanup failed on disconnect: $e');
    }

    dropboxClientId = null;
    dropboxRefreshToken = null;
    _consumedCompactionGeneration = okrStorage.compactionGeneration;
    syncError = null;
    canForceOverwrite = false;
    _lastSyncAttemptAt = null;
    _safeNotifyListeners();
  }

  Future<void> _bestEffortReloadPrefs(SharedPreferences? prefs) async {
    if (prefs == null) return;
    try {
      await prefs.reload();
    } catch (reloadErr) {
      debugPrint('myOKR: prefs.reload() failed: $reloadErr');
    }
  }

  Future<bool> _removeForceOverwriteFlag(SharedPreferences? prefs) async {
    SharedPreferences? p = prefs;
    try {
      p ??= await SharedPreferences.getInstance();
      final removed = await p.remove(kForceSyncOverwritePrefKey);
      if (!removed) {
        _pendingForceFlagClear = true;
        await _bestEffortReloadPrefs(p);
      }
      return removed;
    } catch (e) {
      _pendingForceFlagClear = true;
      await _bestEffortReloadPrefs(p);
      debugPrint('myOKR: failed to remove $kForceSyncOverwritePrefKey: $e');
      return false;
    }
  }

  Future<void> _retryClearForceOverwriteFlag(
    SharedPreferences? existingPrefs,
  ) async {
    SharedPreferences? p = existingPrefs;
    var removed = false;
    for (var attempt = 0; attempt < 2 && !removed; attempt++) {
      try {
        p ??= await SharedPreferences.getInstance();
        removed = await p.remove(kForceSyncOverwritePrefKey);
      } catch (e) {
        debugPrint(
          'myOKR: force-sync-overwrite clear attempt ${attempt + 1} threw: $e',
        );
      }
    }
    if (removed) {
      _pendingForceFlagClear = false;
      okrStorage.clearRollbackStaleFlag();
    } else {
      _pendingForceFlagClear = true;
      await _bestEffortReloadPrefs(p);
      debugPrint(
        'myOKR: failed to clear $kForceSyncOverwritePrefKey after sync; in-process & history checks will prevent repeat overwrite',
      );
    }
  }

  Future<bool> syncData({
    bool forceUpload = false,
    bool allowCompactionOverwrite = true,
  }) async {
    final clientId = dropboxClientId;
    final refreshToken = dropboxRefreshToken;
    if (clientId == null ||
        clientId.isEmpty ||
        refreshToken == null ||
        refreshToken.isEmpty ||
        isSyncing ||
        _disposed) {
      return false;
    }

    final epoch = _syncConnectionEpoch;
    isSyncing = true;
    syncError = null;
    canForceOverwrite = false;
    _lastSyncAttemptAt = _clock();
    _safeNotifyListeners();

    var mergedPersisted = false;

    try {
      // Read local binary FIRST so store initialization & 2 MB compaction
      // finish before inspecting the force-sync-overwrite flag.
      final initialLocalBin = await okrStorage.getAutomergeBinary();
      if (epoch != _syncConnectionEpoch || _disposed) {
        return false;
      }

      SharedPreferences? prefs;
      final compactionGen = okrStorage.compactionGeneration;
      var compactedSinceLastSync = false;
      var hasStaleCompactionFlag =
          okrStorage.rollbackLeftStaleFlag || _pendingForceFlagClear;
      try {
        prefs = await SharedPreferences.getInstance();
        final rawFlag = prefs.getString(kForceSyncOverwritePrefKey) == '1';
        if (rawFlag && initialLocalBin.isEmpty) {
          final cleared = await _removeForceOverwriteFlag(prefs);
          if (!cleared) {
            hasStaleCompactionFlag = true;
          }
        } else if (rawFlag && !allowCompactionOverwrite) {
          // Consume and attempt to clear any pre-init compaction flag BEFORE
          // the network call so a transient offline error on connectDropbox()
          // can never let the next syncData() overwrite the newly connected
          // cloud account.
          _consumedCompactionGeneration = compactionGen;
          final cleared = await _removeForceOverwriteFlag(prefs);
          if (!cleared) {
            hasStaleCompactionFlag = true;
          }
        } else if (okrStorage.rollbackLeftStaleFlag ||
            _pendingForceFlagClear ||
            (rawFlag && _consumedCompactionGeneration == compactionGen)) {
          // A previous sync in this process already consumed this compaction
          // generation, or a prior remove()/rollback failed to clear the pref:
          // never force-overwrite; retry removing the pref after sync.
          hasStaleCompactionFlag = true;
        } else {
          compactedSinceLastSync = rawFlag;
        }
      } catch (e) {
        debugPrint('myOKR: non-fatal prefs read failed in syncData: $e');
      }

      void guardSyncEpoch() {
        if (epoch != _syncConnectionEpoch || _disposed) {
          throw const DropboxSyncException('Sync cancelled: account disconnected');
        }
      }

      final success = await dropboxService.syncWithDropbox(
        clientId: clientId,
        refreshToken: refreshToken,
        getLocalBinary: () async {
          guardSyncEpoch();
          return okrStorage.getAutomergeBinary();
        },
        mergeExternalBinary: (remoteBinary) async {
          guardSyncEpoch();
          final merged = await okrStorage.mergeExternalBinary(remoteBinary);
          mergedPersisted = true;
          return merged;
        },
        sharesHistoryWithRemote: (remoteBinary) async {
          guardSyncEpoch();
          return okrStorage.sharesHistoryWithRemote(remoteBinary);
        },
        forceUpload: forceUpload,
        compactedSinceLastSync: compactedSinceLastSync,
      );

      if (epoch != _syncConnectionEpoch || _disposed) {
        return false;
      }

      if (success) {
        if (compactedSinceLastSync || !allowCompactionOverwrite) {
          _consumedCompactionGeneration = compactionGen;
        }
        final nowStr = _clock().toIso8601String();
        lastSyncTime = nowStr;
        if (compactedSinceLastSync || hasStaleCompactionFlag) {
          await _retryClearForceOverwriteFlag(prefs);
        }
        try {
          final p = prefs ?? await SharedPreferences.getInstance();
          await p.setString('last_sync_time', nowStr);
        } catch (e) {
          debugPrint('myOKR: non-fatal prefs write failed after sync: $e');
        }

        await reloadFromStore(force: true);
      }

      return success;
    } catch (e) {
      // If remote changes were merged and saved locally before upload failed,
      // refresh RAM so UI state never diverges from disk.
      if (mergedPersisted && !_disposed) {
        try {
          await reloadFromStore(force: true);
        } catch (_) {}
      }

      if (epoch != _syncConnectionEpoch || _disposed) {
        return false;
      }

      if (e is DropboxAuthException) {
        await disconnectDropbox();
        syncError =
            'Dropbox connection is invalid or expired. Please reconnect.';
      } else if (e is CrdtWriteException) {
        syncError = e.message;
        canForceOverwrite = okrStorage.hasPersistedDoc &&
            (e.code == 'REMOTE_CORRUPT' ||
                e.code == 'FOREIGN_MERGE_UNREPRESENTABLE');
      } else {
        syncError = e.toString();
      }
      return false;
    } finally {
      isSyncing = false;
      _safeNotifyListeners();
    }
  }

  /// Refreshes all in-memory collections from the Automerge store in a single
  /// FFI call without flipping [isLoading] (zero spinner flicker during sync
  /// or rollback). When [force] is `true` (e.g. post-merge reload), waits for
  /// any overlapping optimistic writes to settle so merged remote data is never
  /// silently dropped.
  Future<void> reloadFromStore({bool force = false}) =>
      _loadFromStore(silent: true, force: force);

  Future<void> loadAllData() => _loadFromStore(silent: false, force: false);

  Future<void> _loadFromStore({
    required bool silent,
    required bool force,
  }) async {
    final gen = ++_loadGeneration;
    if (!silent) {
      isLoading = true;
      _safeNotifyListeners();
    }

    try {
      if (force && _pendingOptimisticWrites > 0) {
        await flushPendingWrites();
        if (gen != _loadGeneration || _disposed) return;
      }

      var raw = await okrStorage.readAllState();
      if (gen != _loadGeneration || _disposed) return;

      final timerState = await pomodoroStorage.loadTimerState(
        docTimerState: raw['timerState'],
        hasDocTimerState: true,
      );
      if (gen != _loadGeneration || _disposed) return;

      // What was read lacks a write made since: applying it would take that
      // change off the screen, and the next whole-list save would undo it.
      while (_pendingOptimisticWrites > 0 && silent) {
        if (!force) return;
        // A task write waits its turn before it reaches the store's queue.
        await _taskDiffChain;
        await flushPendingWrites();
        if (gen != _loadGeneration || _disposed) return;
        raw = await okrStorage.readAllState();
        if (gen != _loadGeneration || _disposed) return;
      }

      cycles = normalizeCycles(raw['cycles']);
      objectives = normalizeObjectives(raw['objectives']);
      keyResults = normalizeKeyResults(raw['keyResults']);
      reviews = normalizeReviews(raw['reviews']);
      habits = normalizeHabits(raw['habits']);
      walkthroughState = raw['walkthroughState'] is String
          ? raw['walkthroughState'] as String
          : null;

      settings = normalizeSettings(raw['settings']);
      final rawTasks = raw['tasks'];
      tasks = rawTasks is List
          ? rawTasks
              .map((e) => normalizeTask(e))
              .whereType<Map<String, dynamic>>()
              .toList()
          : <Map<String, dynamic>>[];
      _lastPersistedTasksJson = jsonEncode(tasks);

      final rawHistory = raw['history'];
      history = rawHistory is List
          ? rawHistory
              .map((e) => normalizeDailyRecord(e))
              .whereType<Map<String, dynamic>>()
              .toList()
          : <Map<String, dynamic>>[];

      activeTaskId = timerState?['activeTaskId'] as String?;

      if (reviews.isNotEmpty) {
        await repairReviews();
      }
    } finally {
      if (!silent && gen == _loadGeneration) {
        isLoading = false;
      }
      if (gen == _loadGeneration) {
        _safeNotifyListeners();
      }
    }
  }

  // Active cycle logic
  Map<String, dynamic>? get activeCycle {
    if (cycles.isEmpty) return null;
    if (selectedCycleId != null) {
      final selected =
          cycles.where((c) => c['id'] == selectedCycleId).firstOrNull;
      if (selected != null) return selected;
    }
    final now = _clock();
    try {
      return cycles.firstWhere(
        (c) => c['month'] == now.month - 1 && c['year'] == now.year,
      );
    } catch (_) {
      try {
        return cycles.firstWhere((c) => c['isActive'] == true);
      } catch (_) {
        return cycles.last;
      }
    }
  }

  void selectCycle(String cycleId) {
    selectedCycleId = cycleId;
    _safeNotifyListeners();
  }

  // Progress Calculations
  double getEffectiveCurrentValue(
    Map<String, dynamic> kr, {
    List<Map<String, dynamic>>? overrideHabits,
  }) {
    final mode = kr['completionMode'] as String? ?? 'manual';
    final krId = kr['id'] as String?;
    final rawCurrent = (kr['currentValue'] as num?)?.toDouble() ?? 0.0;

    if (mode == 'manual' || krId == null) {
      return rawCurrent;
    }

    if (mode == 'habit') {
      final habitId = kr['habitId'] as String?;
      if (habitId == null) return 0.0;

      final habitList = overrideHabits ?? habits;
      final habit = habitList.firstWhere(
        (h) => h['id'] == habitId,
        orElse: () => <String, dynamic>{},
      );
      if (habit.isEmpty) return 0.0;

      final objId = kr['objectiveId'] as String?;
      final obj = objectives.firstWhere(
        (o) => o['id'] == objId,
        orElse: () => <String, dynamic>{},
      );
      if (obj.isEmpty) return 0.0;

      final cycleId = obj['cycleId'] as String?;
      final cycle = cycles.firstWhere(
        (c) => c['id'] == cycleId,
        orElse: () => <String, dynamic>{},
      );
      if (cycle.isEmpty) return 0.0;

      final cycleMonth = (cycle['month'] as num?)?.toInt();
      final cycleYear = (cycle['year'] as num?)?.toInt();
      if (cycleMonth == null || cycleYear == null) return 0.0;

      final ticks = habit['ticks'];
      if (ticks is! List) return 0.0;

      int matchCount = 0;
      for (final tick in ticks) {
        if (tick is String) {
          final parts = tick.split('-');
          if (parts.length == 3) {
            final year = int.tryParse(parts[0]);
            final month = int.tryParse(parts[1]);
            if (year == cycleYear &&
                month != null &&
                (month - 1) == cycleMonth) {
              matchCount++;
            }
          }
        }
      }
      return matchCount.toDouble();
    }

    final linkedTasks = tasks.where((t) => t['keyResultId'] == krId).toList();

    switch (mode) {
      case 'focus_hours':
        final focusDurationMinutes =
            (settings['focusDuration'] as num?)?.toDouble() ?? 25.0;
        double totalMinutes = 0.0;
        for (final t in linkedTasks) {
          final p = (t['completedPomodoros'] as num?)?.toDouble() ?? 0.0;
          totalMinutes += p * focusDurationMinutes;
        }
        final hours = totalMinutes / 60.0;
        return (hours * 100).round() / 100.0;

      case 'focus_pomodoros':
        double totalPomos = 0.0;
        for (final t in linkedTasks) {
          totalPomos += (t['completedPomodoros'] as num?)?.toDouble() ?? 0.0;
        }
        return totalPomos;

      case 'completed_tasks':
        int completedCount = 0;
        for (final t in linkedTasks) {
          if (t['isCompleted'] == true) {
            completedCount++;
          }
        }
        return completedCount.toDouble();

      default:
        return rawCurrent;
    }
  }

  double getEffectiveCurrentValueAsOf(
    Map<String, dynamic> kr,
    String endDate, {
    List<Map<String, dynamic>>? overrideHabits,
  }) {
    final mode = kr['completionMode'] as String? ?? 'manual';
    final krId = kr['id'] as String?;
    final rawCurrent = (kr['currentValue'] as num?)?.toDouble() ?? 0.0;

    if (mode == 'manual' || krId == null) {
      return rawCurrent;
    }

    if (mode == 'habit') {
      final habitId = kr['habitId'] as String?;
      if (habitId == null) return 0.0;

      final habitList = overrideHabits ?? habits;
      final habit = habitList.firstWhere(
        (h) => h['id'] == habitId,
        orElse: () => <String, dynamic>{},
      );
      if (habit.isEmpty) return 0.0;

      final objId = kr['objectiveId'] as String?;
      final obj = objectives.firstWhere(
        (o) => o['id'] == objId,
        orElse: () => <String, dynamic>{},
      );
      if (obj.isEmpty) return 0.0;

      final cycleId = obj['cycleId'] as String?;
      final cycle = cycles.firstWhere(
        (c) => c['id'] == cycleId,
        orElse: () => <String, dynamic>{},
      );
      if (cycle.isEmpty) return 0.0;

      final cycleMonth = (cycle['month'] as num?)?.toInt();
      final cycleYear = (cycle['year'] as num?)?.toInt();
      if (cycleMonth == null || cycleYear == null) return 0.0;

      final ticks = habit['ticks'];
      if (ticks is! List) return 0.0;

      int matchCount = 0;
      for (final tick in ticks) {
        if (tick is String && tick.compareTo(endDate) <= 0) {
          final parts = tick.split('-');
          if (parts.length == 3) {
            final year = int.tryParse(parts[0]);
            final month = int.tryParse(parts[1]);
            if (year == cycleYear &&
                month != null &&
                (month - 1) == cycleMonth) {
              matchCount++;
            }
          }
        }
      }
      return matchCount.toDouble();
    }

    final linkedTasks = tasks.where((t) => t['keyResultId'] == krId).toList();
    final linkedIds = linkedTasks.map((t) => t['id'] as String).toSet();

    switch (mode) {
      case 'focus_hours':
        final focusDurationMinutes =
            (settings['focusDuration'] as num?)?.toDouble() ?? 25.0;
        int count = 0;
        for (final day in history) {
          final date = day['date'] as String?;
          if (date != null && date.compareTo(endDate) <= 0) {
            final sessions = day['sessions'];
            if (sessions is List) {
              for (final s in sessions) {
                if (s is Map &&
                    s['type'] == 'focus' &&
                    s['completed'] == true &&
                    s['taskId'] != null &&
                    linkedIds.contains(s['taskId'])) {
                  count++;
                }
              }
            }
          }
        }
        final totalMinutes = count * focusDurationMinutes;
        final hours = totalMinutes / 60.0;
        return (hours * 100).round() / 100.0;

      case 'focus_pomodoros':
        int count = 0;
        for (final day in history) {
          final date = day['date'] as String?;
          if (date != null && date.compareTo(endDate) <= 0) {
            final sessions = day['sessions'];
            if (sessions is List) {
              for (final s in sessions) {
                if (s is Map &&
                    s['type'] == 'focus' &&
                    s['completed'] == true &&
                    s['taskId'] != null &&
                    linkedIds.contains(s['taskId'])) {
                  count++;
                }
              }
            }
          }
        }
        return count.toDouble();

      case 'completed_tasks':
        int count = 0;
        for (final t in linkedTasks) {
          if (t['isCompleted'] == true) {
            final completedAt = t['completedAt'] as String?;
            if (completedAt != null &&
                completedAt
                        .substring(0, min(10, completedAt.length))
                        .compareTo(endDate) <=
                    0) {
              count++;
            }
          }
        }
        return count.toDouble();

      default:
        return rawCurrent;
    }
  }

  Future<void> repairReviews() async {
    if (reviews.isEmpty) return;

    final changedReviews = <Map<String, dynamic>>[];

    final repaired = reviews.map((r) {
      final compAt = r['completedAt'];
      if (compAt is! String || compAt.isEmpty) return r;
      final weekStart = r['weekStartDate'] as String?;
      final weekEnd = r['weekEndDate'] as String?;
      final entries = r['entries'];
      if (weekStart == null || weekEnd == null || entries is! List) return r;

      final parts = weekStart.split('-').map(int.tryParse).toList();
      if (parts.length != 3 || parts.any((p) => p == null)) return r;
      final dt = DateTime.utc(parts[0]!, parts[1]!, parts[2]!);
      final prevSun = dt.subtract(
        Duration(days: dt.weekday == DateTime.monday ? 1 : dt.weekday),
      );
      final prevSunStr =
          "${prevSun.year.toString().padLeft(4, '0')}-${prevSun.month.toString().padLeft(2, '0')}-${prevSun.day.toString().padLeft(2, '0')}";

      bool entriesChanged = false;
      final updatedEntries = (entries.whereType<Map>()).map((entryMap) {
        final entry = Map<String, dynamic>.from(entryMap);
        final krId = entry['keyResultId'] as String?;
        final kr = keyResults.firstWhere(
          (k) => k['id'] == krId,
          orElse: () => <String, dynamic>{},
        );
        final mode = kr['completionMode'] as String? ?? 'manual';
        if (kr.isEmpty || mode == 'manual') return entry;

        final correctPrev = getEffectiveCurrentValueAsOf(kr, prevSunStr);
        final correctCurr = getEffectiveCurrentValueAsOf(kr, weekEnd);

        final prevVal = (entry['previousValue'] as num?)?.toDouble() ?? 0.0;
        final currVal = (entry['currentValue'] as num?)?.toDouble() ?? 0.0;

        if (prevVal != correctPrev || currVal != correctCurr) {
          entriesChanged = true;
          entry['previousValue'] = correctPrev;
          entry['currentValue'] = correctCurr;
        }
        return entry;
      }).toList();

      if (entriesChanged) {
        final updatedReview = Map<String, dynamic>.from(r);
        updatedReview['entries'] = updatedEntries;
        changedReviews.add(updatedReview);
        return updatedReview;
      }
      return r;
    }).toList();

    if (changedReviews.isNotEmpty) {
      await okrStorage.applyReviewRepairsInPlace(
        changedReviews,
        nowIso: _clock().toUtc().toIso8601String(),
      );
      reviews = repaired;
      _applyReviewSyncToMemory(repaired);
      _safeNotifyListeners();
      return;
    }

    await syncKeyResultsFromReviews(repaired);
  }

  /// Purely updates RAM [keyResults] from the latest completed review in
  /// [sourceReviews]; returns `true` if any KR changed in memory.
  bool _applyReviewSyncToMemory(List<Map<String, dynamic>> sourceReviews) {
    bool changed = false;
    final nowIso = _clock().toUtc().toIso8601String();

    final updatedKRs = keyResults.map((kr) {
      final krId = kr['id'] as String?;
      if (krId == null) return kr;

      final krReviews = sourceReviews.where((r) {
        final compAt = r['completedAt'];
        if (compAt is! String || compAt.isEmpty) return false;
        final entries = r['entries'];
        return entries is List &&
            entries.any((e) => e is Map && e['keyResultId'] == krId);
      }).toList();

      krReviews.sort((a, b) {
        final dateA = a['weekStartDate'] as String? ?? '';
        final dateB = b['weekStartDate'] as String? ?? '';
        return dateB.compareTo(dateA);
      });

      if (krReviews.isNotEmpty) {
        final latestReview = krReviews.first;
        final entries = (latestReview['entries'] as List)
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
        final entry = entries.firstWhere(
          (e) => e['keyResultId'] == krId,
          orElse: () => <String, dynamic>{},
        );
        if (entry.isNotEmpty) {
          final newCurr = (entry['currentValue'] as num?)?.toDouble() ?? 0.0;
          final newConf = entry['confidence'] as String? ?? 'not_set';
          final currVal = (kr['currentValue'] as num?)?.toDouble() ?? 0.0;
          final currConf = kr['confidence'] as String? ?? 'not_set';

          if ((currVal - newCurr).abs() > 1e-12 || currConf != newConf) {
            changed = true;
            final updated = Map<String, dynamic>.from(kr);
            updated['currentValue'] = newCurr;
            updated['confidence'] = newConf;
            updated['updatedAt'] = nowIso;
            return updated;
          }
        }
      }
      return kr;
    }).toList();

    if (changed) {
      keyResults = updatedKRs;
    }
    return changed;
  }

  Future<void> syncKeyResultsFromReviews([
    List<Map<String, dynamic>>? overrideReviews,
  ]) async {
    final currentReviews = overrideReviews ?? reviews;
    if (currentReviews.isEmpty || keyResults.isEmpty) return;

    final changed = _applyReviewSyncToMemory(currentReviews);
    if (!changed) return;

    try {
      await okrStorage.syncKeyResultsFromReviewsInPlace(
        nowIso: _clock().toUtc().toIso8601String(),
      );
      _safeNotifyListeners();
    } catch (_) {
      await reloadFromStore();
      rethrow;
    }
  }

  Future<void> saveReview(Map<String, dynamic> review) async {
    final rId = review['id'] as String?;
    final weekStart = review['weekStartDate'] as String?;

    final existingIdx = reviews.indexWhere(
      (r) =>
          (rId != null && rId.isNotEmpty && r['id'] == rId) ||
          (weekStart != null &&
              weekStart.isNotEmpty &&
              r['weekStartDate'] == weekStart),
    );
    final existing = existingIdx >= 0 ? reviews[existingIdx] : null;

    final payload = Map<String, dynamic>.from(review);
    if ((payload['id'] as String?)?.isEmpty ?? true) {
      payload['id'] = (existing?['id'] as String?)?.isNotEmpty == true
          ? existing!['id'] as String
          : _clock().millisecondsSinceEpoch.toString();
    }

    await okrStorage.saveCompletedReviewAtomic(
      payload,
      nowIso: _clock().toUtc().toIso8601String(),
    );
    await reloadFromStore();
  }

  Future<void> deleteReview(String reviewId) async {
    await okrStorage.deleteReviewByIdInPlace(
      reviewId,
      nowIso: _clock().toUtc().toIso8601String(),
    );
    await reloadFromStore();
  }

  // --- Habit CRUD & OKR Linkage Fallback ---
  Future<void> saveHabits(List<Map<String, dynamic>> newHabits) async {
    habits = newHabits;
    await okrStorage.saveHabits(newHabits);
    _safeNotifyListeners();
  }

  Future<void> saveHabit(Map<String, dynamic> habit) async {
    final nowIso = _clock().toUtc().toIso8601String();
    final item = Map<String, dynamic>.from(habit);
    item.remove('order');
    if (item['id'] == null || (item['id'] as String).isEmpty) {
      item['id'] = 'habit_${_clock().millisecondsSinceEpoch}';
    }
    item['createdAt'] ??= nowIso;
    item['updatedAt'] = nowIso;
    item['status'] ??= 'want_to_form';
    item['ticks'] ??= <String>[];

    final existingIdx = habits.indexWhere((h) => h['id'] == item['id']);
    final itemId = item['id'] as String;
    if (existingIdx >= 0) {
      final updated = await okrStorage.updateHabitInPlace(
        itemId,
        name: item['name'] as String?,
        status: item['status'] as String?,
        nowIso: nowIso,
      );
      final normalized = normalizeHabit(updated ?? item);
      if (normalized != null) {
        final liveIdx = habits.indexWhere((h) => h['id'] == itemId);
        final next = [...habits];
        if (liveIdx >= 0) {
          next[liveIdx] = normalized;
        } else {
          next.add(normalized);
        }
        habits = next;
      }
    } else {
      await okrStorage.addHabit(item);
      final normalized = normalizeHabit(item);
      if (normalized != null) {
        final liveIdx = habits.indexWhere((h) => h['id'] == itemId);
        final next = [...habits];
        if (liveIdx >= 0) {
          next[liveIdx] = normalized;
        } else {
          next.add(normalized);
        }
        habits = next;
      }
    }
    _safeNotifyListeners();
  }

  Future<void> updateHabitStatus(String habitId, String status) async {
    final nowIso = _clock().toUtc().toIso8601String();
    _pendingOptimisticWrites++;
    habits = habits.map((h) {
      if (h['id'] == habitId) {
        final item = Map<String, dynamic>.from(h);
        item['status'] = status;
        item['updatedAt'] = nowIso;
        return item;
      }
      return h;
    }).toList();
    _safeNotifyListeners();

    try {
      await okrStorage.setHabitStatus(habitId, status, nowIso: nowIso);
    } catch (_) {
      _pendingOptimisticWrites--;
      await reloadFromStore();
      rethrow;
    }
    _pendingOptimisticWrites--;
  }

  Future<void> toggleHabitTick(String habitId, String dateStr) async {
    final idx = habits.indexWhere((h) => h['id'] == habitId);
    if (idx < 0) return;

    final nowIso = _clock().toUtc().toIso8601String();
    final existingTicks = habits[idx]['ticks'] is List
        ? List<String>.from(habits[idx]['ticks'] as List)
        : <String>[];
    final nextTicked = !existingTicks.contains(dateStr);

    final nextTicks = List<String>.from(existingTicks);
    if (nextTicked) {
      nextTicks.add(dateStr);
    } else {
      nextTicks.removeWhere((t) => t == dateStr);
    }
    nextTicks.sort();

    _pendingOptimisticWrites++;
    final updatedItem = Map<String, dynamic>.from(habits[idx]);
    updatedItem['ticks'] = nextTicks;
    updatedItem['updatedAt'] = nowIso;
    final nextHabits = [...habits];
    nextHabits[idx] = updatedItem;
    habits = nextHabits;
    _safeNotifyListeners();

    try {
      await okrStorage.setHabitTickInPlace(
        habitId,
        dateStr,
        nextTicked,
        nowIso: nowIso,
      );
    } catch (_) {
      _pendingOptimisticWrites--;
      await reloadFromStore();
      rethrow;
    }
    _pendingOptimisticWrites--;
  }

  Future<void> deleteHabit(String habitId) async {
    final now = _clock();
    await okrStorage.deleteHabitAtomic(
      habitId,
      todayIso: _formatLocalDate(now),
      nowIso: now.toUtc().toIso8601String(),
    );
    await reloadFromStore();
  }

  int computeObjectiveProgress(String objId) {
    final krs = keyResults.where((kr) => kr['objectiveId'] == objId).toList();
    if (krs.isEmpty) return 0;

    double totalPct = 0;
    for (final kr in krs) {
      final target = (kr['targetValue'] as num?)?.toDouble() ?? 0;
      final current = getEffectiveCurrentValue(kr);
      final pct = target > 0 ? (current / target) * 100 : 0.0;
      totalPct += min(100.0, pct);
    }

    return (totalPct / krs.length).round();
  }

  int computeOverallProgress(String cycleId) {
    final cycleObjs = objectives.where((o) => o['cycleId'] == cycleId).toList();
    if (cycleObjs.isEmpty) return 0;

    double totalPct = 0;
    for (final obj in cycleObjs) {
      totalPct += computeObjectiveProgress(obj['id']);
    }

    return (totalPct / cycleObjs.length).round();
  }

  // Key Result CRUD
  Future<void> saveKeyResult(Map<String, dynamic> kr) async {
    final krId = kr['id'] as String?;
    final nowIso = _clock().toUtc().toIso8601String();
    final item = Map<String, dynamic>.from(kr);

    final isExisting =
        krId != null && krId.isNotEmpty && keyResults.any((k) => k['id'] == krId);

    if (!isExisting) {
      if (krId == null || krId.isEmpty) {
        item['id'] = _clock().millisecondsSinceEpoch.toString();
      }
      item['createdAt'] ??= nowIso;
      item['updatedAt'] = nowIso;
      final mode = item['completionMode'] as String? ?? 'manual';
      if (mode != 'manual') {
        item.remove('currentValue');
      }
      if (mode != 'habit') {
        item.remove('habitId');
      }

      final created = await okrStorage.createKeyResultInPlace(
        item,
        nowIso: nowIso,
        validateParent: false,
      );
      final normalized = normalizeKeyResult(created) ?? normalizeKeyResult(item);
      if (normalized != null) {
        keyResults = [...keyResults, normalized];
        _safeNotifyListeners();
      }
      return;
    }

    final existingIdx = keyResults.indexWhere((k) => k['id'] == krId);
    final existing = keyResults[existingIdx];
    final nextMode = (item['completionMode'] as String?) ??
        (existing['completionMode'] as String?) ??
        'manual';

    final patch = <String, dynamic>{};
    if (item['title'] is String) patch['title'] = item['title'];
    if (item['targetValue'] is num) patch['targetValue'] = item['targetValue'];
    if (item['unit'] is String) patch['unit'] = item['unit'];
    if (item['completionMode'] is String) {
      patch['completionMode'] = item['completionMode'];
    }
    if (item['confidence'] is String) patch['confidence'] = item['confidence'];
    if (item['order'] is num) patch['order'] = item['order'];

    if (nextMode == 'manual' && item['currentValue'] is num) {
      patch['currentValue'] = item['currentValue'];
    }
    if (nextMode == 'habit') {
      final hid = item['habitId'] as String?;
      if (hid != null && hid.trim().isNotEmpty) {
        patch['habitId'] = hid.trim();
      } else if (existing['habitId'] != null) {
        patch['habitId'] = null;
      }
    } else if (existing['habitId'] != null) {
      patch['habitId'] = null;
    }

    // Optimistic RAM update so rapid +/- taps on manual KRs read latest state.
    _pendingOptimisticWrites++;
    final optimistic = Map<String, dynamic>.from(existing)..addAll(patch);
    if (patch['habitId'] == null && patch.containsKey('habitId')) {
      optimistic.remove('habitId');
    }
    optimistic['updatedAt'] = nowIso;
    final nextList = [...keyResults];
    nextList[existingIdx] = normalizeKeyResult(optimistic) ?? optimistic;
    keyResults = nextList;
    _safeNotifyListeners();

    try {
      await okrStorage.updateKeyResultInPlace(krId, patch, nowIso: nowIso);
    } catch (_) {
      _pendingOptimisticWrites--;
      await reloadFromStore();
      rethrow;
    }
    _pendingOptimisticWrites--;
  }

  Future<void> deleteKeyResult(String krId) async {
    await okrStorage.deleteKeyResultInPlace(
      krId,
      clearTaskLinks: true,
      nowIso: _clock().toUtc().toIso8601String(),
    );
    await reloadFromStore();
  }

  Future<void> updateKRConfidence(String krId, String confidence) async {
    final idx = keyResults.indexWhere((kr) => kr['id'] == krId);
    if (idx < 0) return;

    const validConfidences = {'on_track', 'at_risk', 'off_track', 'not_set'};
    final safeConfidence =
        validConfidences.contains(confidence) ? confidence : 'not_set';
    final nowIso = _clock().toUtc().toIso8601String();

    _pendingOptimisticWrites++;
    final updated = Map<String, dynamic>.from(keyResults[idx]);
    updated['confidence'] = safeConfidence;
    updated['updatedAt'] = nowIso;
    final next = [...keyResults];
    next[idx] = updated;
    keyResults = next;
    _safeNotifyListeners();

    try {
      // Send ONLY {'confidence': safeConfidence} so derived KRs never fail
      // Rust's DERIVED_KR_READONLY guard.
      await okrStorage.updateKeyResultInPlace(
        krId,
        <String, dynamic>{'confidence': safeConfidence},
        nowIso: nowIso,
      );
    } catch (_) {
      _pendingOptimisticWrites--;
      await reloadFromStore();
      rethrow;
    }
    _pendingOptimisticWrites--;
  }

  Future<void> createNextCycle() async {
    final now = _clock();
    final lastCycle = cycles.isNotEmpty
        ? cycles.reduce((latest, c) {
            final latestVal = (((latest['year'] as num?)?.toInt() ?? 0) * 12) +
                ((latest['month'] as num?)?.toInt() ?? 0);
            final cVal = (((c['year'] as num?)?.toInt() ?? 0) * 12) +
                ((c['month'] as num?)?.toInt() ?? 0);
            return cVal > latestVal ? c : latest;
          })
        : null;

    int nextMonth;
    int nextYear;

    if (lastCycle != null) {
      final m = (lastCycle['month'] as num?)?.toInt() ?? 0;
      final y = (lastCycle['year'] as num?)?.toInt() ?? now.year;
      nextMonth = m == 11 ? 0 : m + 1;
      nextYear = m == 11 ? y + 1 : y;
    } else {
      nextMonth = now.month - 1;
      nextYear = now.year;
    }

    final result = await okrStorage.ensureCycleForMonth(
      nextMonth,
      nextYear,
      requestedId: now.millisecondsSinceEpoch.toString(),
      nowIso: now.toUtc().toIso8601String(),
    );
    await reloadFromStore();
    final cycleMap = result['cycle'];
    if (cycleMap is Map && cycleMap['id'] is String) {
      selectedCycleId = cycleMap['id'] as String;
      _safeNotifyListeners();
    }
  }

  Future<void> cloneActiveCycle() async {
    final source = activeCycle;
    if (source == null) return;

    final now = _clock();
    final latest = cycles.reduce((acc, c) {
      final accVal = (((acc['year'] as num?)?.toInt() ?? 0) * 12) +
          ((acc['month'] as num?)?.toInt() ?? 0);
      final cVal = (((c['year'] as num?)?.toInt() ?? 0) * 12) +
          ((c['month'] as num?)?.toInt() ?? 0);
      return cVal > accVal ? c : acc;
    });

    final m = (latest['month'] as num?)?.toInt() ?? 0;
    final y = (latest['year'] as num?)?.toInt() ?? now.year;
    final nextMonth = m == 11 ? 0 : m + 1;
    final nextYear = m == 11 ? y + 1 : y;

    final ts = now.millisecondsSinceEpoch;
    final nowIso = now.toUtc().toIso8601String();
    final newCycle = <String, dynamic>{
      'id': ts.toString(),
      'name': getMonthName(nextMonth, nextYear),
      'month': nextMonth,
      'year': nextYear,
      'isActive': false,
      'createdAt': nowIso,
    };

    final sourceObjs =
        objectives.where((o) => o['cycleId'] == source['id']).toList();
    final objIdMap = <String, String>{};
    final newObjs = <Map<String, dynamic>>[];

    for (int i = 0; i < sourceObjs.length; i++) {
      final oldId = sourceObjs[i]['id'] as String;
      final newId = '${ts}_obj_$i';
      objIdMap[oldId] = newId;

      final clonedObj = Map<String, dynamic>.from(sourceObjs[i]);
      clonedObj['id'] = newId;
      clonedObj['cycleId'] = newCycle['id'];
      clonedObj['createdAt'] = nowIso;
      newObjs.add(clonedObj);
    }

    final newKrs = <Map<String, dynamic>>[];
    for (final kr in keyResults) {
      final oldObjId = kr['objectiveId'] as String?;
      if (oldObjId != null && objIdMap.containsKey(oldObjId)) {
        final clonedKr = Map<String, dynamic>.from(kr);
        clonedKr['id'] = '${ts}_kr_${newKrs.length}';
        clonedKr['objectiveId'] = objIdMap[oldObjId];
        clonedKr['currentValue'] = 0;
        clonedKr['confidence'] = 'not_set';
        clonedKr['createdAt'] = nowIso;
        clonedKr['updatedAt'] = nowIso;
        newKrs.add(clonedKr);
      }
    }

    final result = await okrStorage.appendClonedCycleAtomic(
      <String, dynamic>{
        'cycle': newCycle,
        'objectives': newObjs,
        'keyResults': newKrs,
      },
      allowEmptyObjectives: true,
    );
    await reloadFromStore();

    if (result['status'] == 'copied') {
      final cycleMap = result['cycle'];
      if (cycleMap is Map && cycleMap['id'] is String) {
        selectedCycleId = cycleMap['id'] as String;
        _safeNotifyListeners();
      }
    }
  }

  /// Mirrors all 4 Rust `delete_cycle_in_place` guards:
  /// 1. Future cycle (`year * 12 + month > currentMonthIndex`)
  /// 2. Not the active Day-plan cycle for today's Monday..Sunday week
  /// 3. No objectives reference it
  /// 4. No weekly reviews reference it
  Set<String> get deletableCycleIds {
    final now = _clock();
    final currentMonthIndex = now.year * 12 + (now.month - 1);
    final (todayWeekMonth, todayWeekYear) = _todayCycleMonth(now);

    final objectiveCycles =
        objectives.map((o) => o['cycleId'] as String?).whereType<String>().toSet();
    final reviewCycles =
        reviews.map((r) => r['cycleId'] as String?).whereType<String>().toSet();

    // Identify the preferred cycle for today's Mon..Sun week (matches Rust
    // `doc_codec::cycle_beats`: hasGoals -> oldest createdAt (missing = "") -> lowest id).
    String? activeTodayCycleId;
    final todayCandidates = cycles.where((c) {
      final id = (c['id'] as String?)?.trim() ?? '';
      return id.isNotEmpty &&
          (c['month'] as num?)?.toInt() == todayWeekMonth &&
          (c['year'] as num?)?.toInt() == todayWeekYear;
    }).toList();
    if (todayCandidates.isNotEmpty) {
      todayCandidates.sort((a, b) {
        final aId = (a['id'] as String).trim();
        final bId = (b['id'] as String).trim();
        final aGoals = objectiveCycles.contains(aId) ? 0 : 1;
        final bGoals = objectiveCycles.contains(bId) ? 0 : 1;
        if (aGoals != bGoals) return aGoals.compareTo(bGoals);
        final aCreated = a['createdAt'] as String? ?? '';
        final bCreated = b['createdAt'] as String? ?? '';
        if (aCreated != bCreated) return aCreated.compareTo(bCreated);
        return aId.compareTo(bId);
      });
      activeTodayCycleId = (todayCandidates.first['id'] as String).trim();
    }

    final futureEmptyCycles = cycles.where((c) {
      final cId = c['id'] as String?;
      if (cId == null || cId.isEmpty) return false;
      final idx = (((c['year'] as num?)?.toInt() ?? 0) * 12) +
          ((c['month'] as num?)?.toInt() ?? 0);
      final isFuture = idx > currentMonthIndex;
      if (!isFuture) return false;
      if (cId == activeTodayCycleId) return false;
      if (objectiveCycles.contains(cId)) return false;
      if (reviewCycles.contains(cId)) return false;
      return true;
    });

    return futureEmptyCycles.map((c) => c['id'] as String).toSet();
  }

  Future<void> deleteCycle(String cycleId) async {
    await okrStorage.deleteCycleInPlace(
      cycleId,
      todayIso: _formatLocalDate(_clock()),
    );
    if (selectedCycleId == cycleId) {
      selectedCycleId = null;
    }
    await reloadFromStore();
  }

  // Objective CRUD
  Future<void> saveObjective(Map<String, dynamic> obj) async {
    final objId = obj['id'] as String?;
    final nowIso = _clock().toUtc().toIso8601String();
    final item = Map<String, dynamic>.from(obj);

    final isExisting =
        objId != null && objId.isNotEmpty && objectives.any((o) => o['id'] == objId);

    if (!isExisting) {
      if (objId == null || objId.isEmpty) {
        item['id'] = _clock().millisecondsSinceEpoch.toString();
      }
      item['createdAt'] ??= nowIso;
      final created = await okrStorage.createObjectiveInPlace(
        item,
        nowIso: nowIso,
        validateParent: false,
      );
      final normalized = normalizeObjective(created) ?? normalizeObjective(item);
      if (normalized != null) {
        objectives = [...objectives, normalized];
        _safeNotifyListeners();
      }
      return;
    }

    final patch = <String, dynamic>{
      if (item['title'] is String) 'title': item['title'],
      'description': item['description'] is String ? item['description'] : null,
      'reward': item['reward'] is String ? item['reward'] : null,
      if (item['order'] is num) 'order': item['order'],
    };

    final updated = await okrStorage.updateObjectiveInPlace(objId, patch);
    final normalized = normalizeObjective(updated) ?? normalizeObjective(item);
    if (normalized != null) {
      final liveIdx = objectives.indexWhere((o) => o['id'] == objId);
      final next = [...objectives];
      if (liveIdx >= 0) {
        next[liveIdx] = normalized;
      } else {
        next.add(normalized);
      }
      objectives = next;
      _safeNotifyListeners();
    }
  }

  Future<void> deleteObjective(String objId) async {
    await okrStorage.deleteObjectiveInPlace(
      objId,
      cascadeKeyResults: true,
      clearTaskLinks: true,
      nowIso: _clock().toUtc().toIso8601String(),
    );
    await reloadFromStore();
  }

  // Today Focus
  List<Map<String, dynamic>> get todayFocusTasks {
    return pickForBudget(tasks, keyResults, activeCycle, settings);
  }

  // Mutations (Save to disk in-place and update state)
  Future<void> saveSettings(Map<String, dynamic> newSettings) async {
    _pendingOptimisticWrites++;
    final merged = Map<String, dynamic>.from(settings)..addAll(newSettings);
    settings = normalizeSettings(merged);
    _safeNotifyListeners();

    try {
      await pomodoroStorage.saveSettings(newSettings);
    } catch (_) {
      _pendingOptimisticWrites--;
      await reloadFromStore();
      rethrow;
    }
    _pendingOptimisticWrites--;
  }

  /// One change the user made to one task. Only what [patch] names is written
  /// (the shape `AutomergeDocHandle.updateTaskInPlace` takes), so what sync or
  /// another screen changed meanwhile stays. It shows at once; then, saved or
  /// refused, the screen takes what the store holds.
  Future<void> updateTask(String taskId, Map<String, dynamic> patch) async {
    tasks = [
      for (final t in tasks) t['id'] == taskId ? applyTaskPatch(t, patch) : t,
    ];
    _pendingOptimisticWrites++;
    _safeNotifyListeners();

    // The queue `saveTasks` uses, so writes land in the order they were made.
    final prevChain = _taskDiffChain;
    final done = Completer<void>();
    _taskDiffChain = done.future;
    try {
      await prevChain;
      await pomodoroStorage.updateTaskInPlace(taskId, patch);
    } finally {
      _pendingOptimisticWrites--;
      done.complete();
      await reloadFromStore(force: true);
    }
  }

  Future<void> saveTasks(List<Map<String, dynamic>> newTasks) async {
    final nextJson = jsonEncode(newTasks);
    final clonedNext = (jsonDecode(nextJson) as List)
        .map((e) => Map<String, dynamic>.from(e as Map))
        .toList();

    final seq = ++_taskWriteSeq;
    _pendingOptimisticWrites++;
    tasks = clonedNext;
    _safeNotifyListeners();

    // Serialize task diffs so `_lastPersistedTasksJson` advances ONLY on
    // successful persistence — if an earlier call fails, the next call diffs
    // cleanly from the true committed baseline without dropping edits.
    final prevChain = _taskDiffChain;
    final done = Completer<void>();
    _taskDiffChain = done.future;

    var shouldReload = false;
    try {
      await prevChain;
      final prevBaseline = _lastPersistedTasksJson;
      final changed = await pomodoroStorage.applyTasksDiffInPlace(
        prevBaseline,
        clonedNext,
      );
      if (changed || nextJson == prevBaseline) {
        _lastPersistedTasksJson = nextJson;
      } else {
        // Store reported no change despite a differing payload: never advance
        // the persisted baseline; reload UI from disk after releasing the
        // optimistic write counter so UI stays aligned with disk.
        shouldReload = true;
      }
    } catch (e) {
      // In the document though not on disk: the write queued next must start
      // from it, or it counts a pomodoro a second time.
      if (e is CrdtWriteException && e.code == kNotPersisted) {
        _lastPersistedTasksJson = nextJson;
      }
      _pendingOptimisticWrites--;
      done.complete();
      if (seq == _taskWriteSeq) {
        await reloadFromStore(force: true);
      }
      rethrow;
    }
    _pendingOptimisticWrites--;
    done.complete();
    if (shouldReload && seq == _taskWriteSeq) {
      await reloadFromStore(force: true);
    }
  }

  /// Atomically replaces synced collections in one Rust transaction (Import /
  /// Clear All Data), preserving `timerState` and unknown future root keys.
  Future<void> replaceAllData(
    Map<String, dynamic> payload, {
    required bool clearMissing,
  }) async {
    await okrStorage.replaceAllDataAtomic(
      payload,
      clearMissing: clearMissing,
    );
    await reloadFromStore();
  }

  /// Clears all synced collections atomically plus device-local timer state.
  Future<void> clearAllData() async {
    await okrStorage.replaceAllDataAtomic(
      const <String, dynamic>{},
      clearMissing: true,
    );
    await pomodoroStorage.clearTimerState();
    selectedCycleId = null;
    await reloadFromStore();
  }

  // Compatibility bulk wrappers retained for callers/tests migrating incrementally.
  Future<void> saveObjectives(List<Map<String, dynamic>> newObjs) async {
    objectives = newObjs;
    await okrStorage.saveObjectives(newObjs);
    _safeNotifyListeners();
  }

  Future<void> saveKeyResults(List<Map<String, dynamic>> newKrs) async {
    keyResults = newKrs;
    await okrStorage.saveKeyResults(newKrs);
    _safeNotifyListeners();
  }

  Future<void> setActiveTaskId(String? id) async {
    activeTaskId = id;
    _safeNotifyListeners();
    final timerState =
        await pomodoroStorage.loadTimerState() ?? <String, dynamic>{};
    timerState['activeTaskId'] = id;
    timerState['lastUpdated'] = _clock().toUtc().toIso8601String();
    await pomodoroStorage.saveTimerState(timerState);
  }
}
