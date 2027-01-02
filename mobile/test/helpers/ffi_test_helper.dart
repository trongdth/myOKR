import 'dart:convert';
import 'dart:io';

import 'package:flutter_rust_bridge/flutter_rust_bridge_for_generated.dart';
import 'package:myokr_mobile/src/rust/frb_generated.dart';
import 'package:myokr_mobile/src/storage/automerge_store.dart';

bool _rustLibInitialized = false;

/// Opens the native debug Rust library for Dart FFI tests on macOS (`.dylib`)
/// and Linux (`.so`), initializing `RustLib` at most once per test isolate.
Future<void> initRustLibForTest() async {
  if (_rustLibInitialized) return;
  ExternalLibrary? externalLibrary;
  if (Platform.isMacOS) {
    externalLibrary =
        ExternalLibrary.open('rust/target/debug/librust_lib_myokr_mobile.dylib');
  } else if (Platform.isLinux) {
    externalLibrary =
        ExternalLibrary.open('rust/target/debug/librust_lib_myokr_mobile.so');
  }
  await RustLib.init(externalLibrary: externalLibrary);
  _rustLibInitialized = true;
}

/// Pure-Dart in-memory [AutomergeStore] for FFI-less widget and lifecycle tests.
///
/// Mirrors the Rule-11 in-place contracts without touching native libraries or
/// disk, while recording call counters for assertions.
class InMemoryAutomergeStore extends AutomergeStore {
  final Map<String, dynamic> _doc;
  bool _persisted;
  int readAllStateCalls = 0;
  int flushCalls = 0;
  int replaceAllDataCalls = 0;

  InMemoryAutomergeStore({
    Map<String, dynamic>? initialState,
    bool hasPersistedDoc = false,
  })  : _doc = initialState != null
            ? Map<String, dynamic>.from(
                jsonDecode(jsonEncode(initialState)) as Map,
              )
            : <String, dynamic>{},
        _persisted = hasPersistedDoc;

  @override
  bool get hasPersistedDoc => _persisted;

  Map<String, dynamic> _deepCloneMap(Map<String, dynamic> m) =>
      Map<String, dynamic>.from(jsonDecode(jsonEncode(m)) as Map);

  List<Map<String, dynamic>> _listOf(String key) {
    final raw = _doc[key];
    if (raw is List) {
      return raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
    }
    return <Map<String, dynamic>>[];
  }

  @override
  Future<void> ensureInitialized() async {}

  @override
  Future<bool> flushQueue({
    Duration timeout = const Duration(seconds: 5),
  }) async {
    flushCalls++;
    return true;
  }

  @override
  Future<void> dispose() async {}

  @override
  Future<Map<String, dynamic>> readAllState() async {
    readAllStateCalls++;
    return _deepCloneMap(_doc);
  }

  @override
  Future<dynamic> getProperty(String key) async {
    final val = _doc[key];
    if (val == null) return null;
    return jsonDecode(jsonEncode(val));
  }

  @override
  Future<void> setRootProperty(String key, Object? value) async {
    if (value == null) {
      _doc.remove(key);
    } else {
      _doc[key] = jsonDecode(jsonEncode(value));
    }
    _persisted = true;
  }

  @override
  Future<Uint8List> getLocalBinary() async {
    if (!_persisted) return Uint8List(0);
    return Uint8List.fromList(utf8.encode(jsonEncode(_doc)));
  }

  @override
  Future<bool> sharesHistoryWithRemote(Uint8List remoteBinary) async => true;

  @override
  Future<Uint8List> mergeExternalBinary(Uint8List remoteBinary) async {
    _persisted = true;
    return remoteBinary;
  }

  @override
  Future<bool> patchSettingsFields(Map<String, dynamic> patch) async {
    final current = _doc['settings'] is Map
        ? Map<String, dynamic>.from(_doc['settings'] as Map)
        : <String, dynamic>{};
    for (final entry in patch.entries) {
      if (entry.value == null) {
        current.remove(entry.key);
      } else {
        current[entry.key] = entry.value;
      }
    }
    _doc['settings'] = current;
    _persisted = true;
    return true;
  }

  @override
  Future<bool> applyTasksDiffInPlace(
    String prevTasksJson,
    List<Map<String, dynamic>> nextTasks,
  ) async {
    _doc['tasks'] = jsonDecode(jsonEncode(nextTasks));
    _persisted = true;
    return true;
  }

  @override
  Future<bool> addHabit(
    Map<String, dynamic> habit, {
    bool refuseUsedId = false,
  }) async {
    final list = _listOf('habits');
    final copy = _deepCloneMap(habit);
    if (!list.any((h) => h['id'] == copy['id'])) {
      list.add(copy);
    }
    _doc['habits'] = list;
    _persisted = true;
    return true;
  }

  @override
  Future<bool> setHabitTickInPlace(
    String habitId,
    String dateIso,
    bool ticked, {
    String? nowIso,
  }) async {
    final list = _listOf('habits');
    for (final h in list) {
      if (h['id'] == habitId) {
        final ticks = h['ticks'] is List
            ? List<String>.from(h['ticks'] as List)
            : <String>[];
        if (ticked) {
          if (!ticks.contains(dateIso)) ticks.add(dateIso);
        } else {
          ticks.removeWhere((t) => t == dateIso);
        }
        ticks.sort();
        h['ticks'] = ticks;
        if (nowIso != null) h['updatedAt'] = nowIso;
      }
    }
    _doc['habits'] = list;
    _persisted = true;
    return true;
  }

  @override
  Future<bool> setHabitStatus(
    String habitId,
    String status, {
    String? nowIso,
  }) async {
    final list = _listOf('habits');
    for (final h in list) {
      if (h['id'] == habitId) {
        h['status'] = status;
        if (nowIso != null) h['updatedAt'] = nowIso;
      }
    }
    _doc['habits'] = list;
    _persisted = true;
    return true;
  }

  @override
  Future<Map<String, dynamic>?> updateHabitInPlace(
    String habitId, {
    String? name,
    String? status,
    String? nowIso,
  }) async {
    final list = _listOf('habits');
    for (final h in list) {
      if (h['id'] == habitId) {
        if (name != null) h['name'] = name;
        if (status != null) h['status'] = status;
        if (nowIso != null) h['updatedAt'] = nowIso;
        _doc['habits'] = list;
        _persisted = true;
        return _deepCloneMap(h);
      }
    }
    return null;
  }

  @override
  Future<Map<String, dynamic>> deleteHabitAtomic(
    String habitId, {
    required String todayIso,
    String? nowIso,
  }) async {
    final habits = _listOf('habits');
    final krs = _listOf('keyResults');
    final converted = <String>[];
    for (final kr in krs) {
      if (kr['habitId'] == habitId) {
        kr['completionMode'] = 'manual';
        kr['unit'] = '%';
        kr.remove('habitId');
        if (nowIso != null) kr['updatedAt'] = nowIso;
        if (kr['id'] is String) converted.add(kr['id'] as String);
      }
    }
    habits.removeWhere((h) => h['id'] == habitId);
    _doc['habits'] = habits;
    _doc['keyResults'] = krs;
    _persisted = true;
    return {'deleted': true, 'convertedKrIds': converted};
  }

  @override
  Future<Map<String, dynamic>> createObjectiveInPlace(
    Map<String, dynamic> input, {
    String? nowIso,
    bool validateParent = true,
  }) async {
    final list = _listOf('objectives');
    final copy = _deepCloneMap(input);
    list.add(copy);
    _doc['objectives'] = list;
    _persisted = true;
    return copy;
  }

  @override
  Future<Map<String, dynamic>> updateObjectiveInPlace(
    String objectiveId,
    Map<String, dynamic> patch,
  ) async {
    final list = _listOf('objectives');
    for (final o in list) {
      if (o['id'] == objectiveId) {
        for (final entry in patch.entries) {
          if (entry.value == null) {
            o.remove(entry.key);
          } else {
            o[entry.key] = entry.value;
          }
        }
        _doc['objectives'] = list;
        _persisted = true;
        return _deepCloneMap(o);
      }
    }
    throw CrdtWriteException('NOT_FOUND', 'Objective not found: $objectiveId');
  }

  @override
  Future<Map<String, dynamic>> deleteObjectiveInPlace(
    String objectiveId, {
    bool cascadeKeyResults = true,
    bool clearTaskLinks = true,
    String? nowIso,
  }) async {
    final objs = _listOf('objectives');
    final krs = _listOf('keyResults');
    final deletedKrIds = krs
        .where((k) => k['objectiveId'] == objectiveId)
        .map((k) => k['id'] as String)
        .toList();
    objs.removeWhere((o) => o['id'] == objectiveId);
    krs.removeWhere((k) => k['objectiveId'] == objectiveId);
    _doc['objectives'] = objs;
    _doc['keyResults'] = krs;
    _persisted = true;
    return {
      'deleted': true,
      'objectiveId': objectiveId,
      'deletedKrIds': deletedKrIds,
      'clearedTaskIds': <String>[],
    };
  }

  @override
  Future<Map<String, dynamic>> createKeyResultInPlace(
    Map<String, dynamic> input, {
    String? nowIso,
    bool validateParent = true,
  }) async {
    final list = _listOf('keyResults');
    final copy = _deepCloneMap(input);
    list.add(copy);
    _doc['keyResults'] = list;
    _persisted = true;
    return copy;
  }

  @override
  Future<Map<String, dynamic>> updateKeyResultInPlace(
    String krId,
    Map<String, dynamic> patch, {
    String? nowIso,
  }) async {
    final list = _listOf('keyResults');
    for (final k in list) {
      if (k['id'] == krId) {
        for (final entry in patch.entries) {
          if (entry.value == null) {
            k.remove(entry.key);
          } else {
            k[entry.key] = entry.value;
          }
        }
        if (nowIso != null) k['updatedAt'] = nowIso;
        _doc['keyResults'] = list;
        _persisted = true;
        return _deepCloneMap(k);
      }
    }
    throw CrdtWriteException('NOT_FOUND', 'Key result not found: $krId');
  }

  @override
  Future<Map<String, dynamic>> deleteKeyResultInPlace(
    String krId, {
    bool clearTaskLinks = true,
    String? nowIso,
  }) async {
    final krs = _listOf('keyResults');
    krs.removeWhere((k) => k['id'] == krId);
    _doc['keyResults'] = krs;
    _persisted = true;
    return {'deleted': true, 'keyResultId': krId, 'clearedTaskIds': <String>[]};
  }

  @override
  Future<Map<String, dynamic>> ensureCycleForMonth(
    int month,
    int year, {
    String? requestedId,
    String? nowIso,
  }) async {
    final cycles = _listOf('cycles');
    final existing = cycles
        .where((c) => c['month'] == month && c['year'] == year)
        .firstOrNull;
    if (existing != null) {
      return {'cycle': _deepCloneMap(existing), 'created': false};
    }
    final created = <String, dynamic>{
      'id': requestedId ?? 'cycle_${year}_$month',
      'name': 'Month $month $year',
      'month': month,
      'year': year,
      'isActive': false,
      'createdAt': nowIso ?? DateTime.now().toUtc().toIso8601String(),
    };
    cycles.add(created);
    _doc['cycles'] = cycles;
    _persisted = true;
    return {'cycle': _deepCloneMap(created), 'created': true};
  }

  @override
  Future<Map<String, dynamic>> appendClonedCycleAtomic(
    Map<String, dynamic> built, {
    bool allowEmptyObjectives = false,
  }) async {
    final cycles = _listOf('cycles');
    final objs = _listOf('objectives');
    final krs = _listOf('keyResults');
    final cycle = _deepCloneMap(built['cycle'] as Map<String, dynamic>);
    cycles.add(cycle);
    for (final o in (built['objectives'] as List? ?? const [])) {
      objs.add(_deepCloneMap(Map<String, dynamic>.from(o as Map)));
    }
    for (final k in (built['keyResults'] as List? ?? const [])) {
      krs.add(_deepCloneMap(Map<String, dynamic>.from(k as Map)));
    }
    _doc['cycles'] = cycles;
    _doc['objectives'] = objs;
    _doc['keyResults'] = krs;
    _persisted = true;
    return {'status': 'copied', 'cycle': cycle, 'cycleCreated': true};
  }

  @override
  Future<Map<String, dynamic>> deleteCycleInPlace(
    String cycleId, {
    required String todayIso,
    bool enforceTodayCycleGuard = true,
  }) async {
    final cycles = _listOf('cycles');
    cycles.removeWhere((c) => c['id'] == cycleId);
    _doc['cycles'] = cycles;
    _persisted = true;
    return {'deleted': true, 'cycleId': cycleId};
  }

  @override
  Future<bool> saveCompletedReviewAtomic(
    Map<String, dynamic> review, {
    String? nowIso,
  }) async {
    final reviews = _listOf('reviews');
    final copy = _deepCloneMap(review);
    final idx = reviews.indexWhere(
      (r) =>
          (copy['id'] != null && r['id'] == copy['id']) ||
          (copy['weekStartDate'] != null &&
              r['weekStartDate'] == copy['weekStartDate']),
    );
    if (idx >= 0) {
      final merged = Map<String, dynamic>.from(reviews[idx]);
      for (final e in copy.entries) {
        if (e.value != null) merged[e.key] = e.value;
      }
      reviews[idx] = merged;
    } else {
      reviews.add(copy);
    }
    _doc['reviews'] = reviews;
    _persisted = true;
    return true;
  }

  @override
  Future<bool> deleteReviewByIdInPlace(String reviewId, {String? nowIso}) async {
    final reviews = _listOf('reviews');
    reviews.removeWhere((r) => r['id'] == reviewId);
    _doc['reviews'] = reviews;
    _persisted = true;
    return true;
  }

  @override
  Future<bool> applyReviewRepairsInPlace(
    List<Map<String, dynamic>> repairedReviews, {
    String? nowIso,
  }) async {
    final reviews = _listOf('reviews');
    for (final rep in repairedReviews) {
      final idx = reviews.indexWhere(
        (r) => r['weekStartDate'] == rep['weekStartDate'],
      );
      if (idx >= 0) {
        reviews[idx]['entries'] = rep['entries'];
      }
    }
    _doc['reviews'] = reviews;
    _persisted = true;
    return true;
  }

  @override
  Future<Map<String, dynamic>> syncKeyResultsFromReviewsInPlace({
    String? nowIso,
  }) async {
    _persisted = true;
    return {'updatedKeyResultIds': <String>[]};
  }

  @override
  Future<bool> setWalkthroughState(String state) async {
    _doc['walkthroughState'] = state;
    _persisted = true;
    return true;
  }

  @override
  Future<bool> replaceAllDataAtomic(
    Map<String, dynamic> payload, {
    required bool clearMissing,
  }) async {
    replaceAllDataCalls++;
    const listKeys = [
      'cycles',
      'objectives',
      'keyResults',
      'reviews',
      'habits',
      'tasks',
      'history',
    ];
    for (final k in listKeys) {
      if (payload.containsKey(k)) {
        _doc[k] = jsonDecode(jsonEncode(payload[k]));
      } else if (clearMissing) {
        _doc[k] = <dynamic>[];
      }
    }
    if (payload.containsKey('settings')) {
      _doc['settings'] = jsonDecode(jsonEncode(payload['settings']));
    } else if (clearMissing) {
      _doc.remove('settings');
    }
    if (payload.containsKey('walkthroughState')) {
      _doc['walkthroughState'] = payload['walkthroughState'];
    } else if (clearMissing) {
      _doc['walkthroughState'] = 'not_seen';
    }
    _persisted = true;
    return true;
  }
}
