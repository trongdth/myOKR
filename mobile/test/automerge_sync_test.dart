import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/rust/api/automerge_ops.dart';

import 'helpers/ffi_test_helper.dart';

void main() {
  setUpAll(() async {
    await initRustLibForTest();
  });

  test('shared-history merge preserves concurrent writes from both devices',
      () async {
    final base = await AutomergeDocHandle.newEmpty();
    addTearDown(base.dispose);
    await base.patchSettingsFields(patchJson: jsonEncode({'focusDuration': 25}));
    final baseBin = await base.saveFull();

    final local = await AutomergeDocHandle.loadBytes(bytes: baseBin);
    addTearDown(local.dispose);
    await local.appendTask(
      taskJson: jsonEncode({
        'id': 't-local',
        'title': 'Local Task',
        'estimatedPomodoros': 1,
        'completedPomodoros': 0,
        'isCompleted': false,
      }),
    );

    final remote = await AutomergeDocHandle.loadBytes(bytes: baseBin);
    addTearDown(remote.dispose);
    await remote.appendTask(
      taskJson: jsonEncode({
        'id': 't-remote',
        'title': 'Remote Task',
        'estimatedPomodoros': 2,
        'completedPomodoros': 0,
        'isCompleted': false,
      }),
    );
    final remoteBin = await remote.saveFull();

    final candidate = await local.prepareRemoteMerge(
      remoteBytes: remoteBin,
      hasPersistedDoc: true,
    );
    addTearDown(candidate.handle.dispose);

    expect(candidate.mode, 'merged');
    final merged = jsonDecode(await candidate.handle.readAllState()) as Map;
    final taskIds = (merged['tasks'] as List).map((t) => (t as Map)['id']).toSet();
    expect(taskIds, containsAll(['t-local', 't-remote']));
  });

  test('disjoint histories fold cleanly via Rule-6 foreign merge', () async {
    final local = await AutomergeDocHandle.newEmpty();
    addTearDown(local.dispose);
    await local.appendTask(
      taskJson: jsonEncode({
        'id': 't-mobile',
        'title': 'Mobile Task',
        'estimatedPomodoros': 1,
        'completedPomodoros': 0,
        'isCompleted': false,
      }),
    );

    final remote = await AutomergeDocHandle.newEmpty();
    addTearDown(remote.dispose);
    await remote.appendTask(
      taskJson: jsonEncode({
        'id': 't-desktop',
        'title': 'Desktop Task',
        'estimatedPomodoros': 2,
        'completedPomodoros': 0,
        'isCompleted': false,
      }),
    );
    final remoteBin = await remote.saveFull();

    final candidate = await local.prepareRemoteMerge(
      remoteBytes: remoteBin,
      hasPersistedDoc: true,
    );
    addTearDown(candidate.handle.dispose);

    expect(candidate.mode, 'folded');
    final merged = jsonDecode(await candidate.handle.readAllState()) as Map;
    final taskIds = (merged['tasks'] as List).map((t) => (t as Map)['id']).toSet();
    expect(taskIds, containsAll(['t-mobile', 't-desktop']));
  });

  test('prepareRemoteMerge rejects corrupt remote binary with REMOTE_CORRUPT',
      () async {
    final local = await AutomergeDocHandle.newEmpty();
    addTearDown(local.dispose);

    await expectLater(
      local.prepareRemoteMerge(
        remoteBytes: Uint8List.fromList([0xDE, 0xAD, 0xBE, 0xEF]),
        hasPersistedDoc: true,
      ),
      throwsA(
        predicate<Object>((e) => e.toString().contains('REMOTE_CORRUPT')),
      ),
    );
  });

  test('reads real Desktop v3 fixture with ObjType::Text strings intact',
      () async {
    final fixtureFile =
        File('rust/tests/fixtures/desktop_v3_fixture.automerge');
    expect(await fixtureFile.exists(), isTrue);
    final bytes = await fixtureFile.readAsBytes();

    final handle = await AutomergeDocHandle.loadBytes(bytes: bytes);
    addTearDown(handle.dispose);

    final state = jsonDecode(await handle.readAllState()) as Map;
    expect(state['walkthroughState'], 'seen');
    expect((state['cycles'] as List).isNotEmpty, isTrue);
    expect((state['tasks'] as List).isNotEmpty, isTrue);
  });
}
