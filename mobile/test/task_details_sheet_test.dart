import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';
import 'package:myokr_mobile/src/widgets/task_details_sheet.dart';

class _FakeOkrStorage extends OkrStorage {}

class _FakePomodoroStorage extends PomodoroStorage {}

class _ThrowingTaskStorageProvider extends _FakeTaskStorageProvider {
  _ThrowingTaskStorageProvider({required super.testTasks});

  @override
  Future<void> saveTasks(List<Map<String, dynamic>> newTasks) async =>
      throw Exception('disk full');
}

class _FakeTaskStorageProvider extends StorageProvider {
  _FakeTaskStorageProvider({required this.testTasks})
      : super(
          okrStorage: _FakeOkrStorage(),
          pomodoroStorage: _FakePomodoroStorage(),
        ) {
    tasks = testTasks;
    isLoading = false;
  }

  final List<Map<String, dynamic>> testTasks;
  int saveCalls = 0;

  @override
  Future<void> saveTasks(List<Map<String, dynamic>> newTasks) async {
    saveCalls++;
    // Mirror real StorageProvider.saveTasks() JSON deep-cloning so tests
    // catch bugs that break `identical()` reference checks.
    tasks = (jsonDecode(jsonEncode(newTasks)) as List)
        .map((e) => Map<String, dynamic>.from(e as Map))
        .toList();
    notifyListeners();
  }
}

void main() {
  Future<void> openSheet(
    WidgetTester tester,
    _FakeTaskStorageProvider provider,
  ) async {
    // Material 3 caps modal bottom sheets at 640 wide, and the test's Ahem
    // font renders text ~2x device width — the POMODOROS row would overflow.
    // Scaling the test text down keeps it inside the cap.
    tester.platformDispatcher.textScaleFactorTestValue = 0.5;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (context) => Center(
            child: ElevatedButton(
              onPressed: () {
                showModalBottomSheet(
                  context: context,
                  isScrollControlled: true,
                  builder: (_) => TaskDetailsSheet(
                    task: provider.tasks.first,
                    provider: provider,
                  ),
                );
              },
              child: const Text('open'),
            ),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
  }

  testWidgets('typing the title fires at most one save (debounced)',
      (tester) async {
    final provider = _FakeTaskStorageProvider(testTasks: [
      {'id': 't1', 'title': 'Original', 'category': 'do'},
    ]);
    await openSheet(tester, provider);

    // Three keystrokes → three onChanged ticks; old code saved each one.
    final titleField = find.byType(TextField).first;
    await tester.enterText(titleField, 'A');
    await tester.enterText(titleField, 'AB');
    await tester.enterText(titleField, 'ABC');
    await tester.pump(const Duration(milliseconds: 600)); // debounce window

    expect(provider.saveCalls, 1);
  });

  testWidgets('closing within the debounce window still saves the edit',
      (tester) async {
    final provider = _FakeTaskStorageProvider(testTasks: [
      {'id': 't1', 'title': 'Original', 'category': 'do'},
    ]);
    await openSheet(tester, provider);

    await tester.enterText(find.byType(TextField).first, 'Renamed');
    // Close before the debounce fires — the edit must not be lost.
    await tester.tap(find.byIcon(Icons.close));
    await tester.pumpAndSettle();

    expect(provider.saveCalls, 1);
    expect(provider.tasks.first['title'], 'Renamed');
  });

  testWidgets('a failing save does not crash the sheet', (tester) async {
    final provider = _ThrowingTaskStorageProvider(testTasks: [
      {'id': 't1', 'title': 'A', 'category': 'do'},
    ]);
    await openSheet(tester, provider);

    // The debounce fires _saveTask, whose save fails — the error must be
    // swallowed, not escaped as an unhandled async exception.
    await tester.enterText(find.byType(TextField).first, 'Renamed');
    await tester.pump(const Duration(milliseconds: 600));
    await tester.pump();

    expect(find.text('Renamed'), findsOneWidget); // sheet still open
  });

  testWidgets('the POMODOROS row fits a narrow phone (375px)', (tester) async {
    // Real-width text at a phone surface: the Ahem test font renders ~2x
    // device width, so 0.5 scale calibrates it to real text (ticket 29).
    // An overflow throws during layout and fails the test.
    tester.platformDispatcher.textScaleFactorTestValue = 0.5;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    await tester.binding.setSurfaceSize(const Size(375, 667));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    final provider = _FakeTaskStorageProvider(testTasks: [
      {'id': 't1', 'title': 'A', 'category': 'do'},
    ]);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (context) => Center(
            child: ElevatedButton(
              onPressed: () {
                showModalBottomSheet(
                  context: context,
                  isScrollControlled: true,
                  builder: (_) => TaskDetailsSheet(
                    task: provider.tasks.first,
                    provider: provider,
                  ),
                );
              },
              child: const Text('open'),
            ),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    expect(find.text('POMODOROS THIS WEEK'), findsOneWidget);
  });

  testWidgets(
      'editing an ID-less task with multiple ID-less todos does not crash or overwrite sibling ID-less tasks',
      (tester) async {
    tester.platformDispatcher.textScaleFactorTestValue = 0.5;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);

    final provider = _FakeTaskStorageProvider(testTasks: [
      {
        'title': 'Alpha sibling',
        'category': 'do',
        'completedPomodoros': 5,
      },
      {
        'title': 'Beta edited target',
        'category': 'decide',
        'completedPomodoros': 1,
        'todos': [
          {'text': 'Todo A', 'completed': false},
          {'text': 'Todo B', 'completed': false},
        ],
      },
    ]);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (context) => Center(
            child: ElevatedButton(
              onPressed: () {
                showModalBottomSheet(
                  context: context,
                  isScrollControlled: true,
                  builder: (_) => TaskDetailsSheet(
                    task: provider.tasks[1],
                    provider: provider,
                  ),
                );
              },
              child: const Text('open'),
            ),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    // Must not crash with duplicate ValueKey(null) on the 2 ID-less todos.
    expect(find.text('Todo A'), findsOneWidget);
    expect(find.text('Todo B'), findsOneWidget);

    await tester.enterText(find.byType(TextField).first, 'Beta renamed');
    await tester.tap(find.byType(Checkbox).first);
    await tester.pump(const Duration(milliseconds: 600));
    await tester.pump();

    expect(provider.tasks.length, 2);
    expect(provider.tasks[0]['title'], 'Alpha sibling');
    expect(provider.tasks[0]['completedPomodoros'], 5);
    expect(provider.tasks[1]['title'], 'Beta renamed');
    expect(provider.tasks[1]['completedPomodoros'], 1);
    expect((provider.tasks[1]['todos'] as List)[0]['completed'], isTrue);
  });

  testWidgets(
      'identical ID-less sibling tasks preserve sibling 0 when editing sibling 1 after JSON clone',
      (tester) async {
    tester.platformDispatcher.textScaleFactorTestValue = 0.5;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);

    final provider = _FakeTaskStorageProvider(testTasks: [
      {'title': 'Same Note', 'category': 'do', 'completedPomodoros': 0},
      {'title': 'Same Note', 'category': 'do', 'completedPomodoros': 0},
    ]);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (context) => Center(
            child: ElevatedButton(
              onPressed: () {
                showModalBottomSheet(
                  context: context,
                  isScrollControlled: true,
                  builder: (_) => TaskDetailsSheet(
                    task: provider.tasks[1],
                    provider: provider,
                  ),
                );
              },
              child: const Text('open'),
            ),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    // Simulate background JSON clone breaking identical() before first edit.
    provider.tasks = (jsonDecode(jsonEncode(provider.tasks)) as List)
        .map((e) => Map<String, dynamic>.from(e as Map))
        .toList();

    await tester.enterText(find.byType(TextField).first, 'Edited second');
    await tester.pump(const Duration(milliseconds: 600));
    await tester.pump();

    expect(provider.tasks[0]['title'], 'Same Note');
    expect(provider.tasks[1]['title'], 'Edited second');
  });

  testWidgets(
      'failed save on ID-less task does not permanently drop subsequent edits',
      (tester) async {
    tester.platformDispatcher.textScaleFactorTestValue = 0.5;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);

    final provider = _FailOnceTaskStorageProvider(testTasks: [
      {'title': 'Alpha', 'category': 'do', 'completedPomodoros': 2},
      {'title': 'Beta', 'category': 'do', 'completedPomodoros': 1},
    ]);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (context) => Center(
            child: ElevatedButton(
              onPressed: () {
                showModalBottomSheet(
                  context: context,
                  isScrollControlled: true,
                  builder: (_) => TaskDetailsSheet(
                    task: provider.tasks[1],
                    provider: provider,
                  ),
                );
              },
              child: const Text('open'),
            ),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    // First save fails — sheet must keep matching 'Beta' on retry!
    await tester.enterText(find.byType(TextField).first, 'Beta attempt 1');
    await tester.pump(const Duration(milliseconds: 600));
    await tester.pump();
    expect(provider.tasks[1]['title'], 'Beta');

    await tester.enterText(find.byType(TextField).first, 'Beta saved');
    await tester.pump(const Duration(milliseconds: 600));
    await tester.pump();

    expect(provider.tasks[0]['title'], 'Alpha');
    expect(provider.tasks[1]['title'], 'Beta saved');
  });
}

class _FailOnceTaskStorageProvider extends _FakeTaskStorageProvider {
  _FailOnceTaskStorageProvider({required super.testTasks});
  bool _failed = false;

  @override
  Future<void> saveTasks(List<Map<String, dynamic>> newTasks) async {
    saveCalls++;
    if (!_failed) {
      _failed = true;
      throw Exception('transient disk error');
    }
    tasks = (jsonDecode(jsonEncode(newTasks)) as List)
        .map((e) => Map<String, dynamic>.from(e as Map))
        .toList();
    notifyListeners();
  }
}
