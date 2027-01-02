import 'dart:io';
import 'dart:typed_data';

import 'package:myokr_mobile/src/okr_normalizer.dart';
import 'package:myokr_mobile/src/storage/automerge_store.dart';

class OkrStorage {
  final Directory? testDirectory;
  final AutomergeStore store;

  OkrStorage({
    this.testDirectory,
    AutomergeStore? store,
  }) : store = store ?? AutomergeStore(testDirectory: testDirectory);

  bool get hasPersistedDoc => store.hasPersistedDoc;

  int get compactionGeneration => store.compactionGeneration;

  bool get rollbackLeftStaleFlag => store.rollbackLeftStaleFlag;

  void clearRollbackStaleFlag() => store.clearRollbackStaleFlag();

  Future<Uint8List> getAutomergeBinary() => store.getLocalBinary();

  Future<bool> sharesHistoryWithRemote(Uint8List remoteBinary) =>
      store.sharesHistoryWithRemote(remoteBinary);

  Future<Uint8List> mergeExternalBinary(Uint8List remoteBinary) =>
      store.mergeExternalBinary(remoteBinary);

  Future<Map<String, dynamic>> readAllState() => store.readAllState();

  Future<bool> flushQueue({Duration timeout = const Duration(seconds: 5)}) =>
      store.flushQueue(timeout: timeout);

  Future<void> saveProperty(String key, dynamic value) =>
      store.setRootProperty(key, value);

  Future<dynamic> getProperty(String key) => store.getProperty(key);

  // --- Cycles ---
  Future<List<Map<String, dynamic>>> loadCycles() async {
    final data = await getProperty('cycles');
    return normalizeCycles(data);
  }

  Future<void> saveCycles(List<Map<String, dynamic>> cycles) async {
    final normalized = normalizeCycles(cycles);
    await saveProperty('cycles', normalized);
  }

  Future<bool> ensureCyclesExist(List<Map<String, dynamic>> defaults) =>
      store.ensureCyclesExist(defaults);

  Future<Map<String, dynamic>> ensureCycleForMonth(
    int month,
    int year, {
    String? requestedId,
    String? nowIso,
  }) =>
      store.ensureCycleForMonth(
        month,
        year,
        requestedId: requestedId,
        nowIso: nowIso,
      );

  Future<Map<String, dynamic>> deleteCycleInPlace(
    String cycleId, {
    required String todayIso,
    bool enforceTodayCycleGuard = true,
  }) =>
      store.deleteCycleInPlace(
        cycleId,
        todayIso: todayIso,
        enforceTodayCycleGuard: enforceTodayCycleGuard,
      );

  Future<Map<String, dynamic>> appendClonedCycleAtomic(
    Map<String, dynamic> built, {
    bool allowEmptyObjectives = false,
  }) =>
      store.appendClonedCycleAtomic(
        built,
        allowEmptyObjectives: allowEmptyObjectives,
      );

  Future<Map<String, dynamic>> copyGoalsToMonthAtomic({
    required String sourceCycleId,
    required int targetMonth,
    required int targetYear,
    required String targetCycleId,
    required String idPrefix,
    String? nowIso,
  }) =>
      store.copyGoalsToMonthAtomic(
        sourceCycleId: sourceCycleId,
        targetMonth: targetMonth,
        targetYear: targetYear,
        targetCycleId: targetCycleId,
        idPrefix: idPrefix,
        nowIso: nowIso,
      );

  // --- Objectives ---
  Future<List<Map<String, dynamic>>> loadObjectives() async {
    final data = await getProperty('objectives');
    return normalizeObjectives(data);
  }

  Future<void> saveObjectives(List<Map<String, dynamic>> objectives) async {
    final normalized = normalizeObjectives(objectives);
    await saveProperty('objectives', normalized);
  }

  Future<Map<String, dynamic>> createGoalAtomic(
    Map<String, dynamic> input, {
    String? nowIso,
  }) =>
      store.createGoalAtomic(input, nowIso: nowIso);

  Future<Map<String, dynamic>> createObjectiveInPlace(
    Map<String, dynamic> input, {
    String? nowIso,
    bool validateParent = true,
  }) =>
      store.createObjectiveInPlace(
        input,
        nowIso: nowIso,
        validateParent: validateParent,
      );

  Future<Map<String, dynamic>> updateObjectiveInPlace(
    String objectiveId,
    Map<String, dynamic> patch,
  ) =>
      store.updateObjectiveInPlace(objectiveId, patch);

  Future<Map<String, dynamic>> deleteObjectiveInPlace(
    String objectiveId, {
    bool cascadeKeyResults = true,
    bool clearTaskLinks = true,
    String? nowIso,
  }) =>
      store.deleteObjectiveInPlace(
        objectiveId,
        cascadeKeyResults: cascadeKeyResults,
        clearTaskLinks: clearTaskLinks,
        nowIso: nowIso,
      );

  // --- Key Results ---
  Future<List<Map<String, dynamic>>> loadKeyResults() async {
    final data = await getProperty('keyResults');
    return normalizeKeyResults(data);
  }

  Future<void> saveKeyResults(List<Map<String, dynamic>> keyResults) async {
    final normalized = normalizeKeyResults(keyResults);
    await saveProperty('keyResults', normalized);
  }

  Future<bool> appendKeyResult(Map<String, dynamic> kr) =>
      store.appendKeyResult(kr);

  Future<Map<String, dynamic>> createKeyResultInPlace(
    Map<String, dynamic> input, {
    String? nowIso,
    bool validateParent = true,
  }) =>
      store.createKeyResultInPlace(
        input,
        nowIso: nowIso,
        validateParent: validateParent,
      );

  Future<Map<String, dynamic>> updateKeyResultInPlace(
    String krId,
    Map<String, dynamic> patch, {
    String? nowIso,
  }) =>
      store.updateKeyResultInPlace(krId, patch, nowIso: nowIso);

  Future<Map<String, dynamic>> deleteKeyResultInPlace(
    String krId, {
    bool clearTaskLinks = true,
    String? nowIso,
  }) =>
      store.deleteKeyResultInPlace(
        krId,
        clearTaskLinks: clearTaskLinks,
        nowIso: nowIso,
      );

  // --- Reviews ---
  Future<List<Map<String, dynamic>>> loadReviews() async {
    final data = await getProperty('reviews');
    return normalizeReviews(data);
  }

  Future<void> saveReviews(List<Map<String, dynamic>> reviews) async {
    final normalized = normalizeReviews(reviews);
    await saveProperty('reviews', normalized);
  }

  Future<Map<String, dynamic>> mergeReviewDraftInPlace(
    Map<String, dynamic> draft, {
    List<String>? dirtyEntryIds,
    List<String>? dirtyPromptIds,
    List<String>? dirtyDerivedEntryIds,
    bool requireExisting = false,
  }) =>
      store.mergeReviewDraftInPlace(
        draft,
        dirtyEntryIds: dirtyEntryIds,
        dirtyPromptIds: dirtyPromptIds,
        dirtyDerivedEntryIds: dirtyDerivedEntryIds,
        requireExisting: requireExisting,
      );

  Future<bool> saveCompletedReviewAtomic(
    Map<String, dynamic> review, {
    String? nowIso,
  }) =>
      store.saveCompletedReviewAtomic(review, nowIso: nowIso);

  Future<bool> reopenReviewInPlace(String weekStart) =>
      store.reopenReviewInPlace(weekStart);

  Future<Map<String, dynamic>> deleteReviewDraftInPlace(String weekStart) =>
      store.deleteReviewDraftInPlace(weekStart);

  Future<bool> deleteReviewByIdInPlace(String reviewId, {String? nowIso}) =>
      store.deleteReviewByIdInPlace(reviewId, nowIso: nowIso);

  Future<bool> applyReviewRepairsInPlace(
    List<Map<String, dynamic>> repairedReviews, {
    String? nowIso,
  }) =>
      store.applyReviewRepairsInPlace(repairedReviews, nowIso: nowIso);

  Future<Map<String, dynamic>> syncKeyResultsFromReviewsInPlace({
    String? nowIso,
  }) =>
      store.syncKeyResultsFromReviewsInPlace(nowIso: nowIso);

  // --- Habits ---
  Future<List<Map<String, dynamic>>> loadHabits() async {
    final data = await getProperty('habits');
    return normalizeHabits(data);
  }

  Future<void> saveHabits(List<Map<String, dynamic>> habits) async {
    final normalized = normalizeHabits(habits);
    await saveProperty('habits', normalized);
  }

  Future<bool> addHabit(
    Map<String, dynamic> habit, {
    bool refuseUsedId = false,
  }) =>
      store.addHabit(habit, refuseUsedId: refuseUsedId);

  Future<bool> setHabitTickInPlace(
    String habitId,
    String dateIso,
    bool ticked, {
    String? nowIso,
  }) =>
      store.setHabitTickInPlace(habitId, dateIso, ticked, nowIso: nowIso);

  Future<bool> setHabitStatus(
    String habitId,
    String status, {
    String? nowIso,
  }) =>
      store.setHabitStatus(habitId, status, nowIso: nowIso);

  Future<Map<String, dynamic>?> updateHabitInPlace(
    String habitId, {
    String? name,
    String? status,
    String? nowIso,
  }) =>
      store.updateHabitInPlace(
        habitId,
        name: name,
        status: status,
        nowIso: nowIso,
      );

  Future<Map<String, dynamic>> deleteHabitAtomic(
    String habitId, {
    required String todayIso,
    String? nowIso,
  }) =>
      store.deleteHabitAtomic(habitId, todayIso: todayIso, nowIso: nowIso);

  // --- Walkthrough & Bulk Replace ---
  Future<bool> setWalkthroughState(String state) =>
      store.setWalkthroughState(state);

  Future<bool> replaceAllDataAtomic(
    Map<String, dynamic> payload, {
    required bool clearMissing,
  }) =>
      store.replaceAllDataAtomic(payload, clearMissing: clearMissing);
}
