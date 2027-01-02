import 'dart:async';
import 'dart:io';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';
import 'package:myokr_mobile/src/storage/automerge_store.dart';
import 'package:myokr_mobile/src/widgets/task_details_sheet.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'helpers/ffi_test_helper.dart';

/// The real provider over a real store, noting what the sheet writes.
class _Provider extends StorageProvider {
  _Provider({required super.okrStorage, required super.pomodoroStorage});

  final writes = <Map<String, dynamic>>[];
  int pending = 0;

  @override
  Future<void> updateTask(String taskId, Map<String, dynamic> patch) {
    writes.add(patch);
    return _counted(() => super.updateTask(taskId, patch));
  }

  @override
  Future<void> saveTasks(List<Map<String, dynamic>> newTasks) =>
      _counted(() => super.saveTasks(newTasks));

  Future<void> _counted(Future<void> Function() write) async {
    pending++;
    try {
      await write();
    } finally {
      pending--;
    }
  }
}

Map<String, dynamic> _task([Map<String, dynamic> fields = const {}]) => {
      'id': 't1',
      'title': 'Plan',
      'category': 'do',
      'estimatedPomodoros': 1,
      'completedPomodoros': 0,
      'isCompleted': false,
      ...fields,
    };

const _todos = [
  {'id': 'a', 'text': 'Todo A', 'completed': false},
  {'id': 'b', 'text': 'Todo B', 'completed': false},
  {'id': 'c', 'text': 'Todo C', 'completed': false},
];

void main() {
  setUpAll(initRustLibForTest);
  setUp(() => SharedPreferences.setMockInitialValues({}));

  /// Runs real file and FFI work to its end. It may wait on writes the sheet
  /// started, whose continuations only run on a pump, so `runAsync` alone would
  /// deadlock.
  Future<T> real<T>(WidgetTester tester, Future<T> Function() action) async {
    late T value;
    Object? failure;
    var done = false;
    await tester.runAsync(() async {
      unawaited(action().then(
        (result) {
          value = result;
          done = true;
        },
        onError: (Object error) {
          failure = error;
          done = true;
        },
      ));
    });
    for (var i = 0; i < 500 && !done; i++) {
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 10)),
      );
      await tester.pump();
    }
    if (!done) fail('real work did not finish');
    if (failure != null) throw failure!;
    return value;
  }

  Future<_Provider> providerWith(
    WidgetTester tester,
    Map<String, dynamic> data,
  ) async {
    late Directory dir;
    final provider = await real(tester, () async {
      dir = await Directory.systemTemp.createTemp('task_sheet_');
      final store = AutomergeStore(testDirectory: dir);
      final provider = _Provider(
        okrStorage: OkrStorage(testDirectory: dir, store: store),
        pomodoroStorage: PomodoroStorage(testDirectory: dir, store: store),
      );
      await provider.replaceAllData(data, clearMissing: false);
      return provider;
    });
    addTearDown(() {
      provider.dispose();
      dir.deleteSync(recursive: true);
    });
    return provider;
  }

  /// Rebuilds. `pumpAndSettle` never returns while a focused field's cursor blinks.
  Future<void> frames(WidgetTester tester) async {
    for (var i = 0; i < 10; i++) {
      await tester.pump(const Duration(milliseconds: 50));
    }
  }

  /// Lets real file and FFI work run until the sheet's writes are done.
  Future<void> settle(WidgetTester tester, _Provider provider) async {
    for (var i = 0; i < 500; i++) {
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 10)),
      );
      await tester.pump();
      if (provider.pending == 0) {
        await frames(tester);
        return;
      }
    }
    fail('the writes did not finish');
  }

  Future<Map<String, dynamic>> storedTask(
    WidgetTester tester,
    _Provider provider,
  ) =>
      real(tester, () async {
        final state = await provider.okrStorage.readAllState();
        return Map<String, dynamic>.from((state['tasks'] as List).first as Map);
      });

  /// Another screen, or a sync, changing the doc while the sheet is open.
  Future<void> elsewhere(
    WidgetTester tester,
    _Provider provider,
    Future<void> Function() change,
  ) async {
    await real(tester, () async {
      await change();
      await provider.reloadFromStore(force: true);
    });
    await frames(tester);
  }

  Future<void> open(
    WidgetTester tester,
    _Provider provider, {
    Size surface = const Size(800, 1800),
  }) async {
    // Material 3 caps modal bottom sheets at 640 wide, and the test's Ahem
    // font renders text ~2x device width: scale it down to fit.
    tester.platformDispatcher.textScaleFactorTestValue = 0.5;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    await tester.binding.setSurfaceSize(surface);
    addTearDown(() => tester.binding.setSurfaceSize(null));

    // The screens that open the sheet rebuild from the provider, as this does.
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: ListenableBuilder(
          listenable: provider,
          builder: (context, _) => Center(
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
    await frames(tester);
  }

  Finder titleField() => find.byType(TextField).first;
  Finder todoBox(String text) => find.descendant(
        of: find.widgetWithText(ListTile, text),
        matching: find.byType(Checkbox),
      );
  List<String> ids(Object? list) =>
      [for (final item in (list as List? ?? const [])) item['id'] as String];

  testWidgets('what changed elsewhere survives the edits made in the sheet',
      (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [
        _task({
          'todos': [_todos.first],
        }),
      ],
    });
    await open(tester, provider);

    await elsewhere(tester, provider, () async {
      await provider.pomodoroStorage.updateTaskInPlace('t1', {
        'description': 'From the desktop',
        'category': 'delegate',
        'todoOps': {
          'add': [
            {'id': 'z', 'text': 'Remote todo'},
          ],
        },
        'commentOps': {
          'add': [
            {'id': 'cm', 'text': 'Remote comment'},
          ],
        },
      });
    });
    expect(find.text('Remote todo'), findsOneWidget);
    expect(find.text('From the desktop'), findsOneWidget);
    expect(find.text('Delegate'), findsOneWidget);

    await tester.enterText(titleField(), 'Plan the week');
    await tester.tap(todoBox('Todo A'));
    await tester.pump(const Duration(milliseconds: 600));
    await settle(tester, provider);

    final task = await storedTask(tester, provider);
    expect(task['title'], 'Plan the week');
    expect(task['description'], 'From the desktop');
    expect(task['category'], 'delegate');
    expect(
      [for (final t in task['todos'] as List) '${t['id']}:${t['completed']}'],
      ['a:true', 'z:false'],
    );
    expect(ids(task['comments']), ['cm']);
  });

  testWidgets('each control writes only what it changed', (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [
        _task({'todos': _todos}),
      ],
    });
    await open(tester, provider);

    await tester.tap(find.byIcon(Icons.add_circle_outline));
    await settle(tester, provider);
    await tester.tap(todoBox('Todo B'));
    await settle(tester, provider);
    await tester.tap(find.descendant(
      of: find.widgetWithText(ListTile, 'Todo C'),
      matching: find.byIcon(Icons.delete),
    ));
    await settle(tester, provider);

    expect(provider.writes, [
      {'estimatedPomodoros': 2},
      {
        'todoOps': {
          'update': [
            {'id': 'b', 'completed': true},
          ],
        },
      },
      {
        'todoOps': {
          'removeIds': ['c'],
        },
      },
    ]);
    expect(ids((await storedTask(tester, provider))['todos']), ['a', 'b']);
  });

  testWidgets('typing the title writes it once, after a pause', (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [_task()],
    });
    await open(tester, provider);

    for (final text in ['A', 'AB', 'ABC ']) {
      await tester.enterText(titleField(), text);
    }
    await tester.pump(const Duration(milliseconds: 600));
    await settle(tester, provider);

    expect(provider.writes, [
      {'title': 'ABC'},
    ]);
    // The space typed last stays in the field.
    expect(find.text('ABC '), findsOneWidget);
  });

  testWidgets('closing saves the title and description still being typed',
      (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [_task()],
    });
    await open(tester, provider);

    await tester.tap(find.text('Edit'));
    await frames(tester);
    await tester.enterText(find.byType(TextField).at(1), 'Draft notes');
    await tester.enterText(titleField(), 'Renamed');
    // Close before the debounce fires.
    await tester.tap(find.byIcon(Icons.close));
    await frames(tester);
    await settle(tester, provider);

    expect(tester.takeException(), isNull);
    final task = await storedTask(tester, provider);
    expect(task['title'], 'Renamed');
    expect(task['description'], 'Draft notes');
  });

  testWidgets('an emptied description is removed', (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [
        _task({'description': 'Old notes'}),
      ],
    });
    await open(tester, provider);

    await tester.tap(find.text('Edit'));
    await frames(tester);
    await tester.enterText(find.byType(TextField).at(1), '');
    await tester.tap(find.text('Save'));
    await settle(tester, provider);

    expect(
      (await storedTask(tester, provider)).containsKey('description'),
      isFalse,
    );
  });

  testWidgets('a new comment is stored last and shown first', (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [
        _task({
          'comments': [
            {
              'id': 'old',
              'text': 'Older',
              'createdAt': '2026-01-01T08:00:00.000Z',
            },
          ],
        }),
      ],
    });
    await open(tester, provider);

    await tester.enterText(
        find.widgetWithText(TextField, 'Add a comment...'), 'Newer');
    await tester.tap(find.byIcon(Icons.send));
    await settle(tester, provider);

    var comments = (await storedTask(tester, provider))['comments'] as List;
    expect(comments.map((c) => c['text']), ['Older', 'Newer']);
    expect(
      tester.getTopLeft(find.text('Newer')).dy,
      lessThan(tester.getTopLeft(find.text('Older')).dy),
    );

    // The delete button under the older comment removes that one.
    await tester.tap(find.byIcon(Icons.delete_outline).last);
    await settle(tester, provider);
    comments = (await storedTask(tester, provider))['comments'] as List;
    expect(comments.map((c) => c['text']), ['Newer']);
  });

  testWidgets('a subtask dragged to the end is stored last', (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [
        _task({'todos': _todos}),
      ],
    });
    await open(tester, provider);
    ReorderableListView list() => tester
        .widget<ReorderableListView>(find.byType(ReorderableListView));

    // Flutter's indexes: "before the item now at newIndex".
    list().onReorder(0, 3);
    await settle(tester, provider);
    expect(ids((await storedTask(tester, provider))['todos']), ['b', 'c', 'a']);

    list().onReorder(0, 2);
    await settle(tester, provider);
    expect(ids((await storedTask(tester, provider))['todos']), ['c', 'b', 'a']);
  });

  /// Long-presses a subtask until the list picks it up.
  Future<TestGesture> pickUp(WidgetTester tester, String text) async {
    final drag = await tester.startGesture(tester.getCenter(find.text(text)));
    await tester.pump(kLongPressTimeout + const Duration(milliseconds: 100));
    await drag.moveBy(const Offset(0, 10));
    await tester.pump();
    return drag;
  }

  /// The subtasks on screen, from the top.
  List<String> shownTodos(WidgetTester tester) => [
        for (final element in find
            .descendant(
              of: find.byType(ReorderableListView),
              matching: find.byType(ListTile),
            )
            .evaluate())
          (((element.widget as ListTile).title as Text).data!)
              .replaceFirst('Todo ', '')
              .toLowerCase(),
      ];

  testWidgets('a subtask dragged to the end by hand is stored last',
      (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [
        _task({'todos': _todos}),
      ],
    });
    await open(tester, provider);

    final drag = await pickUp(tester, 'Todo A');
    await drag.moveBy(const Offset(0, 400));
    await tester.pump(const Duration(milliseconds: 300));
    await drag.up();
    await frames(tester);
    await settle(tester, provider);

    expect(tester.takeException(), isNull);
    expect(
        ids((await storedTask(tester, provider))['todos']), ['b', 'c', 'a']);
    expect(shownTodos(tester), ['b', 'c', 'a']);
  });

  // The drag counts positions in the list as it was picked up.
  const reorderB = {
    'reorder': {'movingId': 'b', 'targetId': 'a'},
  };
  for (final (change, ops, left) in [
    ('reordered', reorderB, ['b', 'a', 'c']),
    (
      'added to',
      {
        'add': [
          {'id': 'd', 'text': 'Todo D'},
        ],
      },
      ['a', 'b', 'c', 'd'],
    ),
    ('cut', {'removeIds': ['c']}, ['a', 'b']),
  ]) {
    testWidgets('a list $change elsewhere mid-drag drops the drag',
        (tester) async {
      final provider = await providerWith(tester, {
        'tasks': [
          _task({'todos': _todos}),
        ],
      });
      await open(tester, provider);

      final drag = await pickUp(tester, 'Todo A');
      await elsewhere(tester, provider, () async {
        await provider.pomodoroStorage
            .updateTaskInPlace('t1', {'todoOps': ops});
      });
      // Let go without having moved.
      await drag.up();
      await frames(tester);
      await settle(tester, provider);

      expect(tester.takeException(), isNull);
      expect(ids((await storedTask(tester, provider))['todos']), left);
      expect(shownTodos(tester), left);
    });
  }

  testWidgets('a touch off the rows mid-drag moves nothing after a sync reorder',
      (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [
        _task({'todos': _todos}),
      ],
    });
    await open(tester, provider);
    final slotOfC = tester.getCenter(find.text('Todo C'));

    final drag = await pickUp(tester, 'Todo A');
    await elsewhere(tester, provider, () async {
      await provider.pomodoroStorage
          .updateTaskInPlace('t1', {'todoOps': reorderB});
    });
    for (var i = 0; i < 20; i++) {
      await drag.moveBy(const Offset(0, 20));
      await tester.pump(const Duration(milliseconds: 20));
    }
    await tester.pump(const Duration(milliseconds: 400));
    // The gap the drag leaves among the rows belongs to no row.
    final second = await tester.startGesture(Offset(300, slotOfC.dy));
    await tester.pump(const Duration(milliseconds: 50));
    await second.up();
    await tester.pump(const Duration(milliseconds: 400));
    await drag.up();
    await frames(tester);
    await settle(tester, provider);

    expect(tester.takeException(), isNull);
    expect(
        ids((await storedTask(tester, provider))['todos']), ['b', 'a', 'c']);
    expect(shownTodos(tester), ['b', 'a', 'c']);
  });

  for (final (how, release) in [
    ('dropped where it was', (TestGesture drag) => drag.up()),
    ('cancelled by the system', (TestGesture drag) => drag.cancel()),
  ]) {
    testWidgets('the list follows the task again after a drag is $how',
        (tester) async {
      final provider = await providerWith(tester, {
        'tasks': [
          _task({'todos': _todos}),
        ],
      });
      await open(tester, provider);

      final drag =
          await tester.startGesture(tester.getCenter(find.text('Todo A')));
      await tester.pump(kLongPressTimeout + const Duration(milliseconds: 100));
      await release(drag);
      await frames(tester);
      await tester.tap(todoBox('Todo B'));
      await settle(tester, provider);

      expect(tester.widget<Checkbox>(todoBox('Todo B')).value, isTrue);
    });
  }

  // Flutter drops a drag without a word when another row is touched.
  for (final (timing, dropFirst) in [
    ('while the drop is still moving', true),
    ('by a second finger during the drag', false),
  ]) {
    testWidgets('a row ticked $timing shows as ticked', (tester) async {
      final provider = await providerWith(tester, {
        'tasks': [
          _task({'todos': _todos}),
        ],
      });
      await open(tester, provider);

      final drag =
          await tester.startGesture(tester.getCenter(find.text('Todo A')));
      await tester.pump(kLongPressTimeout + const Duration(milliseconds: 100));
      await drag.moveBy(const Offset(0, 400));
      await tester.pump(const Duration(milliseconds: 300));
      if (dropFirst) await drag.up();
      await tester.tap(todoBox('Todo B'));
      if (!dropFirst) await drag.up();
      await frames(tester);
      await settle(tester, provider);

      expect(tester.takeException(), isNull);
      expect(tester.widget<Checkbox>(todoBox('Todo B')).value, isTrue);
    });
  }

  testWidgets('a title and a description typed back as they were are not written',
      (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [
        _task({'description': 'Old notes'}),
      ],
    });
    await open(tester, provider);

    await tester.tap(find.text('Edit'));
    await frames(tester);
    await tester.enterText(find.byType(TextField).at(1), 'Old notes, and');
    await tester.enterText(find.byType(TextField).at(1), 'Old notes');
    await tester.enterText(titleField(), 'Plan B');
    await tester.enterText(titleField(), 'Plan');
    await elsewhere(tester, provider, () async {
      await provider.pomodoroStorage.updateTaskInPlace('t1', {
        'title': 'Renamed on the desktop',
        'description': 'Notes from the desktop',
      });
    });
    await tester.tap(find.byIcon(Icons.close));
    await frames(tester);
    await settle(tester, provider);

    final task = await storedTask(tester, provider);
    expect(task['title'], 'Renamed on the desktop');
    expect(task['description'], 'Notes from the desktop');
    expect(provider.writes, isEmpty);
  });

  testWidgets('a write the store refuses does not crash the sheet',
      (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [
        _task({'todos': _todos}),
      ],
    });
    await open(tester, provider);
    // Deleted on another device; the screen has not reloaded yet.
    await real(
      tester,
      () => provider.pomodoroStorage.updateTaskInPlace('t1', {
        'todoOps': {
          'removeIds': ['a'],
        },
      }),
    );

    await tester.tap(todoBox('Todo A'));
    await settle(tester, provider);

    expect(tester.takeException(), isNull);
    expect(find.text('Todo A'), findsNothing);
    expect(ids((await storedTask(tester, provider))['todos']), ['b', 'c']);
  });

  testWidgets('a task removed elsewhere cannot be edited', (tester) async {
    final provider = await providerWith(tester, {
      'tasks': [_task()],
    });
    await open(tester, provider);

    await elsewhere(tester, provider, () => provider.saveTasks([]));

    expect(find.text('This task was removed.'), findsOneWidget);
    expect(find.byType(TextField), findsNothing);
  });

  testWidgets('a key result of another cycle stays selected in the picker',
      (tester) async {
    final now = DateTime.now();
    final provider = await providerWith(tester, {
      'cycles': [
        {'id': 'now', 'month': now.month - 1, 'year': now.year},
        {'id': 'past', 'month': 0, 'year': now.year - 1},
      ],
      'objectives': [
        {'id': 'o-now', 'cycleId': 'now', 'title': 'Now'},
        {'id': 'o-past', 'cycleId': 'past', 'title': 'Past'},
      ],
      'keyResults': [
        {'id': 'kr-now', 'objectiveId': 'o-now', 'title': 'Current KR'},
        {'id': 'kr-past', 'objectiveId': 'o-past', 'title': 'Last year KR'},
      ],
      'tasks': [
        _task({'keyResultId': 'kr-past'}),
      ],
    });

    await open(tester, provider);

    expect(tester.takeException(), isNull);
    expect(find.text('Last year KR'), findsOneWidget);
  });

  testWidgets('the POMODOROS row fits a narrow phone (375px)', (tester) async {
    // Real-width text at a phone surface: an overflow throws during layout.
    final provider = await providerWith(tester, {
      'tasks': [_task()],
    });

    await open(tester, provider, surface: const Size(375, 667));

    expect(find.text('POMODOROS THIS WEEK'), findsOneWidget);
  });
}
