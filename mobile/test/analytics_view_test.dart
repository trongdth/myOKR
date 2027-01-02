import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';
import 'package:myokr_mobile/src/widgets/analytics_view.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'helpers/ffi_test_helper.dart';

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
  });

  group('parseImportPayload', () {
    test('parses every supported section across all 9 synced root keys', () {
      final parsed = parseImportPayload('''
      {
        "settings": {"focusDuration": 30},
        "tasks": [{"id": "t1", "title": "A"}],
        "history": [{"date": "2026-07-20"}],
        "cycles": [{"id": "c1"}],
        "objectives": [{"id": "o1"}],
        "keyResults": [{"id": "k1"}],
        "reviews": [{"id": "r1"}],
        "habits": [{"id": "h1"}],
        "walkthroughState": "dismissed"
      }
      ''');

      expect((parsed['settings'] as Map)['focusDuration'], 30);
      expect(parsed['tasks'], isA<List<Map<String, dynamic>>>());
      expect(parsed['history'], isA<List<Map<String, dynamic>>>());
      expect(parsed['cycles'], isA<List<Map<String, dynamic>>>());
      expect(parsed['objectives'], isA<List<Map<String, dynamic>>>());
      expect(parsed['keyResults'], isA<List<Map<String, dynamic>>>());
      expect(parsed['reviews'], isA<List<Map<String, dynamic>>>());
      expect(parsed['habits'], isA<List<Map<String, dynamic>>>());
      expect(parsed['walkthroughState'], 'dismissed');
    });

    test('a non-map entry in tasks throws', () {
      expect(
        () => parseImportPayload('{"tasks": [{"id": "t1"}, "not-a-map"]}'),
        throwsA(isA<TypeError>()),
      );
    });

    test('settings that is not a map throws', () {
      expect(
        () => parseImportPayload('{"settings": [1, 2, 3]}'),
        throwsA(isA<TypeError>()),
      );
    });

    test('invalid walkthroughState enum throws FormatException', () {
      expect(
        () => parseImportPayload('{"walkthroughState": "bogus"}'),
        throwsA(isA<FormatException>()),
      );
    });
  });

  testWidgets('a payload with a bad entry imports NOTHING (no partial write)',
      (tester) async {
    final store = InMemoryAutomergeStore();
    final provider = StorageProvider(
      okrStorage: OkrStorage(store: store),
      pomodoroStorage: PomodoroStorage(store: store),
    )..isLoading = false;
    addTearDown(provider.dispose);

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(body: AnalyticsView(provider: provider)),
    ));

    await tester.tap(find.text('Import'));
    await tester.pumpAndSettle();

    await tester.enterText(
      find.byType(TextField).last,
      '{"settings": {"focusDuration": 30}, "tasks": [{"id": "t1"}, "bad"]}',
    );
    await tester.tap(find.text('Import').last);
    await tester.pumpAndSettle();

    expect(store.replaceAllDataCalls, 0);
    expect(find.textContaining('Invalid JSON'), findsOneWidget);
  });

  testWidgets('valid Import and Clear use atomic replaceAllDataAtomic',
      (tester) async {
    final store = InMemoryAutomergeStore();
    final provider = StorageProvider(
      okrStorage: OkrStorage(store: store),
      pomodoroStorage: PomodoroStorage(store: store),
    )..isLoading = false;
    addTearDown(provider.dispose);

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(body: AnalyticsView(provider: provider)),
    ));

    await tester.tap(find.text('Import'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byType(TextField).last,
      '{"settings": {"focusDuration": 40}, "habits": [{"id": "h1", "name": "Walk", "status": "in_progress", "ticks": []}], "walkthroughState": "seen"}',
    );
    await tester.tap(find.text('Import').last);
    await tester.pumpAndSettle();

    expect(store.replaceAllDataCalls, 1);
    expect(provider.settings['focusDuration'], 40);
    expect(provider.habits.single['id'], 'h1');
    expect(provider.walkthroughState, 'seen');

    await tester.tap(find.text('Clear'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Delete Everything'));
    await tester.pumpAndSettle();

    expect(store.replaceAllDataCalls, 2);
    expect(provider.habits, isEmpty);
    expect(provider.walkthroughState, 'not_seen');
  });
}
