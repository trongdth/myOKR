import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';
import 'package:myokr_mobile/src/screens/today_screen.dart';

class _FakeOkrStorage extends OkrStorage {}

class _FakePomodoroStorage extends PomodoroStorage {}

class _ThrowingActiveTaskProvider extends _FakeTodayProvider {
  _ThrowingActiveTaskProvider({required super.testTasks});

  @override
  Future<void> setActiveTaskId(String? taskId) async =>
      throw Exception('prefs unavailable');
}

class _FakeTodayProvider extends StorageProvider {
  _FakeTodayProvider({required List<Map<String, dynamic>> testTasks})
      : super(
          okrStorage: _FakeOkrStorage(),
          pomodoroStorage: _FakePomodoroStorage(),
        ) {
    tasks = testTasks;
    keyResults = [];
    isLoading = false;
  }
}

void main() {
  testWidgets('Skip and Start Focus on a task without an id do not crash', (tester) async {
    var focusStarted = false;
    final provider = _FakeTodayProvider(testTasks: [
      {'title': 'Ghost task', 'completed': false},
    ]);

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: TodayScreen(
          provider: provider,
          onStartFocus: () => focusStarted = true,
        ),
      ),
    ));
    await tester.pump();

    expect(find.text('Ghost task'), findsOneWidget);

    await tester.tap(find.text('Skip'));
    await tester.pump();

    // No crash; the id-less task is still listed.
    expect(find.text('Ghost task'), findsOneWidget);
    expect(find.text('Skip'), findsOneWidget);

    await tester.tap(find.text('Start Focus'));
    await tester.pump();

    // No crash; the id-less task cannot start a focus session.
    expect(focusStarted, isFalse);
  });

  testWidgets('a blank id offers no Skip or Start and hides no other task',
      (tester) async {
    await tester.binding.setSurfaceSize(const Size(800, 1600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    var focusStarted = false;
    final provider = _FakeTodayProvider(testTasks: [
      {'id': '', 'title': 'Blank one', 'completed': false},
      {'id': ' ', 'title': 'Blank two', 'completed': false},
    ]);

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: TodayScreen(
          provider: provider,
          onStartFocus: () => focusStarted = true,
        ),
      ),
    ));
    await tester.pump();

    final buttons = tester.widgetList<ButtonStyleButton>(find.ancestor(
      of: find.textContaining(RegExp(r'^(Skip|Start Focus)$')),
      matching: find.bySubtype<ButtonStyleButton>(),
    ));
    expect(buttons.map((b) => b.enabled), everyElement(isFalse));
    expect(buttons, hasLength(4));

    await tester.tap(find.text('Skip').first);
    await tester.tap(find.text('Start Focus').first);
    await tester.pump();
    expect(focusStarted, isFalse);
    expect(find.text('Blank one'), findsOneWidget);
    expect(find.text('Blank two'), findsOneWidget);
  });

  testWidgets('setActiveTaskId failure does not block starting focus', (tester) async {
    var focusStarted = false;
    final provider = _ThrowingActiveTaskProvider(testTasks: [
      {'id': 't1', 'title': 'Real task', 'completed': false},
    ]);

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: TodayScreen(
          provider: provider,
          onStartFocus: () => focusStarted = true,
        ),
      ),
    ));
    await tester.pump();

    await tester.tap(find.text('Start Focus'));
    await tester.pump();

    // The persistence failure is logged, not thrown; the session still starts.
    expect(focusStarted, isTrue);
  });
}
