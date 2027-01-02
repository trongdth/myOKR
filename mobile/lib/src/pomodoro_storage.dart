import 'dart:convert';

import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_normalizer.dart';
import 'package:shared_preferences/shared_preferences.dart';

// TimerState is device-local (ADR-0002): the running timer's ephemeral state
// lives in shared_preferences, not the synced Automerge doc. The migrated flag
// makes the one-time doc → prefs copy genuinely read-once.
const String _kTimerStatePrefKey = 'myokr_timer_state';
const String _kTimerStateMigratedKey = 'myokr_timer_state_migrated';

class PomodoroStorage extends OkrStorage {
  PomodoroStorage({super.testDirectory, super.store});

  static const defaultSettings = {
    'focusDuration': 25,
    'shortBreakDuration': 5,
    'longBreakDuration': 15,
    'pomosBeforeLongBreak': 4,
    'autoStartBreaks': true, // posture ii (matches desktop)
    'autoStartFocus': false,
  };

  // --- Settings ---
  Future<Map<String, dynamic>> loadSettings() async {
    try {
      return normalizeSettings(await getProperty('settings'));
    } catch (_) {
      return normalizeSettings(null);
    }
  }

  /// Field-level in-place settings patch (ADR-0004 & Rule 11), preserving any
  /// unknown sibling keys written by Desktop.
  Future<void> saveSettings(Map<String, dynamic> settings) async {
    await store.patchSettingsFields(settings);
  }

  /// Wholesale wipe used by "Clear All Data" (distinct from `saveSettings({})`).
  Future<void> clearSettings() async {
    await saveProperty('settings', null);
  }

  // --- Tasks ---
  Future<List<Map<String, dynamic>>> loadTasks() async {
    try {
      final data = await getProperty('tasks');
      if (data is! List) return <Map<String, dynamic>>[];
      return data
          .map((e) => normalizeTask(e))
          .whereType<Map<String, dynamic>>()
          .toList();
    } catch (_) {
      return <Map<String, dynamic>>[];
    }
  }

  Future<void> saveTasks(List<Map<String, dynamic>> tasks) async {
    await saveProperty('tasks', tasks);
  }

  Future<bool> appendTask(Map<String, dynamic> task) => store.appendTask(task);

  Future<Map<String, dynamic>> createTaskInPlace(
    Map<String, dynamic> input, {
    String? nowIso,
  }) =>
      store.createTaskInPlace(input, nowIso: nowIso);

  Future<Map<String, dynamic>> updateTaskInPlace(
    String taskId,
    Map<String, dynamic> patch, {
    String? expectedUpdatedAt,
    String? nowIso,
  }) =>
      store.updateTaskInPlace(
        taskId,
        patch,
        expectedUpdatedAt: expectedUpdatedAt,
        nowIso: nowIso,
      );

  Future<bool> applyTasksDiffInPlace(
    String prevTasksJson,
    List<Map<String, dynamic>> nextTasks,
  ) =>
      store.applyTasksDiffInPlace(prevTasksJson, nextTasks);

  Future<bool> toggleTasksCompletionInPlace(
    List<String> taskIds,
    bool completed, {
    String? nowIso,
  }) =>
      store.toggleTasksCompletionInPlace(taskIds, completed, nowIso: nowIso);

  Future<Map<String, dynamic>> deleteTaskInPlace(
    String taskId, {
    bool refuseWithHistory = true,
  }) =>
      store.deleteTaskInPlace(taskId, refuseWithHistory: refuseWithHistory);

  Future<Map<String, dynamic>> assignTaskKeyResultsInPlace(
    Map<String, String> assignments, {
    String? onlyUnlinkedForCycleId,
    bool strict = false,
    String? nowIso,
  }) =>
      store.assignTaskKeyResultsInPlace(
        assignments,
        onlyUnlinkedForCycleId: onlyUnlinkedForCycleId,
        strict: strict,
        nowIso: nowIso,
      );

  // --- History ---
  Future<List<Map<String, dynamic>>> loadHistory() async {
    try {
      final data = await getProperty('history');
      if (data is! List) return <Map<String, dynamic>>[];
      return data
          .map((e) => normalizeDailyRecord(e))
          .whereType<Map<String, dynamic>>()
          .toList();
    } catch (_) {
      return <Map<String, dynamic>>[];
    }
  }

  Future<void> saveHistory(List<Map<String, dynamic>> history) async {
    await saveProperty('history', history);
  }

  Future<Map<String, dynamic>> completePomodoroAtomic({
    String? taskId,
    required Map<String, dynamic> session,
    required String dateKey,
    required int focusMinutes,
    String? nowIso,
  }) =>
      store.completePomodoroAtomic(
        taskId: taskId,
        session: session,
        dateKey: dateKey,
        focusMinutes: focusMinutes,
        nowIso: nowIso,
      );

  Future<bool> recordSessionInHistory({
    required Map<String, dynamic> session,
    required String dateKey,
    required int focusMinutes,
  }) =>
      store.recordSessionInHistory(
        session: session,
        dateKey: dateKey,
        focusMinutes: focusMinutes,
      );

  // --- Timer State (device-local, ADR-0002) ---
  Future<Map<String, dynamic>?> loadTimerState({
    Object? docTimerState,
    bool hasDocTimerState = false,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_kTimerStatePrefKey);
    if (raw != null) {
      try {
        return normalizeTimerState(jsonDecode(raw));
      } catch (_) {
        await prefs.remove(_kTimerStatePrefKey);
        return null;
      }
    }
    // Device storage empty — one-time read-only migration from the doc.
    // Never writes to Automerge or flips hasPersistedDoc.
    if (!(prefs.getBool(_kTimerStateMigratedKey) ?? false)) {
      Map<String, dynamic>? fromDoc;
      try {
        final source =
            hasDocTimerState ? docTimerState : await getProperty('timerState');
        fromDoc = normalizeTimerState(source);
      } catch (_) {
        fromDoc = null;
      }
      try {
        if (fromDoc != null) {
          await prefs.setString(_kTimerStatePrefKey, jsonEncode(fromDoc));
        }
        await prefs.setBool(_kTimerStateMigratedKey, true);
      } catch (_) {
        // Rule 8: a failed preference write must not crash the load flow.
      }
      return fromDoc;
    }
    return null;
  }

  Future<void> saveTimerState(Map<String, dynamic> state) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kTimerStatePrefKey, jsonEncode(state));
    await prefs.setBool(_kTimerStateMigratedKey, true);
  }

  Future<void> clearTimerState() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_kTimerStatePrefKey);
    await prefs.setBool(_kTimerStateMigratedKey, true);
  }
}
