import 'pomodoro_normalizer.dart';

/// What a patch from the Task Details sheet does to a task, so the change can be
/// shown before the store has written it. The store's `updateTaskInPlace` takes
/// more (`bucket`, `dueDate`, `isCompleted`, ...); what the sheet never sends is
/// not covered here.
Map<String, dynamic> applyTaskPatch(
  Map<String, dynamic> task,
  Map<String, dynamic> patch,
) {
  final next = Map<String, dynamic>.from(task);
  for (final key in const [
    'title',
    'description',
    'category',
    'keyResultId',
    'estimatedPomodoros',
    'weeklyPomodoroPlan',
  ]) {
    if (!patch.containsKey(key)) continue;
    final value = patch[key];
    // There is no clearing a title: anything but text leaves it as it was.
    if (key == 'title' && value is! String) continue;
    final clears = value == null ||
        (key == 'description' && value == '') ||
        (key == 'keyResultId' && value is String && value.trim().isEmpty);
    if (clears) {
      next.remove(key);
    } else {
      next[key] = value;
    }
  }
  final todoOps = patch['todoOps'];
  if (todoOps is Map) {
    next['todos'] = _applyChildOps(next['todos'], todoOps, {'completed': false});
  }
  final commentOps = patch['commentOps'];
  if (commentOps is Map) {
    next['comments'] = _applyChildOps(next['comments'], commentOps, const {});
  }
  // As it will read back: a category the app does not know is dropped on load.
  return normalizeTask(next)!;
}

/// The records of a stored list, each a copy that can be changed.
List<Map<String, dynamic>> mapsOf(Object? list) => [
      if (list is List)
        for (final item in list)
          if (item is Map) Map<String, dynamic>.from(item),
    ];

List<Map<String, dynamic>> _applyChildOps(
  Object? list,
  Map<dynamic, dynamic> ops,
  Map<String, dynamic> defaults,
) {
  final items = mapsOf(list);
  final removed = ((ops['removeIds'] as List?) ?? const []).toSet();
  items.removeWhere((item) => removed.contains(item['id']));
  for (final update in (ops['update'] as List?) ?? const []) {
    final index = items.indexWhere((item) => item['id'] == (update as Map)['id']);
    if (index >= 0) {
      items[index] = {...items[index], ...Map<String, dynamic>.from(update as Map)};
    }
  }
  for (final added in (ops['add'] as List?) ?? const []) {
    items.add({
      ...defaults,
      'createdAt': DateTime.now().toUtc().toIso8601String(),
      ...Map<String, dynamic>.from(added as Map),
    });
  }
  final reorder = ops['reorder'];
  if (reorder is Map) {
    final from = items.indexWhere((item) => item['id'] == reorder['movingId']);
    if (from >= 0) {
      final moving = items.removeAt(from);
      final target = reorder['targetId'];
      final to = target == null
          ? items.length
          : items.indexWhere((item) => item['id'] == target);
      items.insert(to < 0 ? from : to, moving);
    }
  }
  return items;
}
