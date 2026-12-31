import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';
import 'package:myokr_mobile/src/screens/habits_screen.dart';
import 'package:myokr_mobile/src/utils/habit_utils.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'helpers/ffi_test_helper.dart';

class _InMemoryHabitsProvider extends StorageProvider {
  _InMemoryHabitsProvider({
    required List<Map<String, dynamic>> testHabits,
    required List<Map<String, dynamic>> testKeyResults,
  }) : this._(
          InMemoryAutomergeStore(
            initialState: {
              'habits': testHabits,
              'keyResults': testKeyResults,
            },
            hasPersistedDoc: true,
          ),
          testHabits,
          testKeyResults,
        );

  _InMemoryHabitsProvider._(
    InMemoryAutomergeStore store,
    List<Map<String, dynamic>> testHabits,
    List<Map<String, dynamic>> testKeyResults,
  ) : super(
          okrStorage: OkrStorage(store: store),
          pomodoroStorage: PomodoroStorage(store: store),
        ) {
    habits = testHabits;
    keyResults = testKeyResults;
    isLoading = false;
  }
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
  });

  group('buildHabitId', () {
    test('yields distinct ids for two habits created in the same millisecond',
        () {
      final a = buildHabitId(0, timestampMs: 1750000000000);
      final b = buildHabitId(1, timestampMs: 1750000000000);

      expect(a, isNot(equals(b)));
    });

    test('embeds the timestamp and sequence in a habit_-prefixed id', () {
      expect(
        buildHabitId(3, timestampMs: 1750000000000),
        'habit_1750000000000_3',
      );
    });
  });

  testWidgets('HabitsScreen renders empty state, adds a habit, and toggles tick',
      (WidgetTester tester) async {
    final provider = _InMemoryHabitsProvider(
      testHabits: [],
      testKeyResults: [],
    );
    addTearDown(provider.dispose);

    await tester.pumpWidget(
      MaterialApp(
        home: HabitsScreen(provider: provider),
      ),
    );

    expect(find.text('No active habits yet. Add one above!'), findsOneWidget);

    await tester.enterText(find.byType(TextField), 'Drink Water Daily');
    await tester.tap(find.text('Add Habit'));
    await tester.pumpAndSettle();

    expect(find.text('Drink Water Daily'), findsOneWidget);
    expect(find.text('Want to form'), findsOneWidget);
    expect(find.text('🔥 0'), findsOneWidget);

    expect(provider.habits.first.containsKey('order'), isFalse);

    final todayStr = getLocalDateString();
    final todayFinder = find.byKey(ValueKey('habit-day-$todayStr'));
    await tester.ensureVisible(todayFinder);
    await tester.pumpAndSettle();
    await tester.tap(todayFinder);
    await tester.pumpAndSettle();

    expect(provider.habits.first['ticks'], contains(contains(todayStr)));
  });

  testWidgets('HabitsScreen deletes habit with OKR linkage warning',
      (WidgetTester tester) async {
    final provider = _InMemoryHabitsProvider(
      testHabits: [
        {
          'id': 'h-1',
          'name': 'Exercise 30 mins',
          'status': 'in_progress',
          'ticks': ['2026-07-10', '2026-07-11'],
        }
      ],
      testKeyResults: [
        {
          'id': 'kr-1',
          'title': '30 Day Workout Challenge',
          'completionMode': 'habit',
          'habitId': 'h-1',
          'targetValue': 30,
          'currentValue': 0,
        }
      ],
    );
    addTearDown(provider.dispose);

    await tester.pumpWidget(
      MaterialApp(
        home: HabitsScreen(provider: provider),
      ),
    );

    expect(find.text('Exercise 30 mins'), findsOneWidget);

    await tester.tap(find.byIcon(Icons.delete_outline));
    await tester.pumpAndSettle();

    expect(find.text('Delete Linked Habit?'), findsOneWidget);
    expect(find.textContaining('30 Day Workout Challenge'), findsOneWidget);

    await tester.tap(find.text('Delete'));
    await tester.pumpAndSettle();

    expect(provider.habits, isEmpty);
    expect(provider.keyResults.first['completionMode'], 'manual');
  });

  testWidgets('add-habit failure shows a snackbar and keeps the typed name',
      (WidgetTester tester) async {
    final provider = _ThrowingHabitsProvider(
      testHabits: [],
      testKeyResults: [],
    );
    addTearDown(provider.dispose);

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: HabitsScreen(provider: provider)),
      ),
    );

    await tester.enterText(find.byType(TextField), 'Drink Water');
    await tester.tap(find.text('Add Habit'));
    await tester.pumpAndSettle();

    expect(find.textContaining('Failed to save'), findsOneWidget);
    expect(find.text('Drink Water'), findsOneWidget);
  });
}

class _ThrowingHabitsProvider extends _InMemoryHabitsProvider {
  _ThrowingHabitsProvider({
    required super.testHabits,
    required super.testKeyResults,
  });

  @override
  Future<void> saveHabit(Map<String, dynamic> habit) async =>
      throw Exception('disk full');
}
