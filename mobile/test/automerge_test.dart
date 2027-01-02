import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:myokr_mobile/src/rust/api/automerge_ops.dart';

import 'helpers/ffi_test_helper.dart';

void main() {
  setUpAll(() async {
    await initRustLibForTest();
  });

  test('AutomergeDocHandle round-trips ObjType::Text properties and snapshots',
      () async {
    final handle = await AutomergeDocHandle.newEmpty();
    addTearDown(handle.dispose);

    await handle.setRootProperty(
      key: 'walkthroughState',
      valueJson: jsonEncode('seen'),
    );
    final raw = await handle.getProperty(key: 'walkthroughState');
    expect(jsonDecode(raw), 'seen');

    final snapshot = await handle.saveFull();
    expect(snapshot, isNotEmpty);

    final reloaded = await AutomergeDocHandle.loadBytes(bytes: snapshot);
    addTearDown(reloaded.dispose);
    final state = jsonDecode(await reloaded.readAllState()) as Map;
    expect(state['walkthroughState'], 'seen');
  });
}
