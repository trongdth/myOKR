/// The id a task can be referred to by, or `null` for one with none: every task
/// with a blank id would otherwise be the same task.
String? nonBlankId(Object? raw) =>
    raw is String && raw.trim().isNotEmpty ? raw : null;
