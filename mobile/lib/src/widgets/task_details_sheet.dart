import 'dart:async';

import 'package:flutter/material.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';
import 'package:myokr_mobile/src/task_id.dart';
import 'package:myokr_mobile/src/task_patch.dart';
import 'package:myokr_mobile/src/theme.dart';

String _textOf(Map<String, dynamic> task, String key) =>
    task[key] is String ? task[key] as String : '';

int? _intOf(Object? value) => value is num ? value.toInt() : null;

/// When a comment was written; the epoch for one that does not say.
DateTime _writtenAt(Map<String, dynamic> comment) =>
    DateTime.tryParse(_textOf(comment, 'createdAt')) ??
    DateTime.fromMillisecondsSinceEpoch(0);

/// Shows one task and edits it. It reads the task the provider holds, so what
/// sync or another screen changes appears here, and every control writes only
/// what the user changed with it.
class TaskDetailsSheet extends StatefulWidget {
  final Map<String, dynamic> task;
  final StorageProvider provider;

  const TaskDetailsSheet({
    super.key,
    required this.task,
    required this.provider,
  });

  @override
  State<TaskDetailsSheet> createState() => _TaskDetailsSheetState();
}

class _TaskDetailsSheetState extends State<TaskDetailsSheet> {
  late final TextEditingController _titleController;
  late final TextEditingController _descController;
  final _todoController = TextEditingController();
  final _commentController = TextEditingController();
  late final String? _taskId = nonBlankId(widget.task['id']);

  bool _isEditingDesc = false;
  bool _editingWeeklyPlan = false;

  // Title keystrokes are debounced — saving per keypress was a full
  // persistence per character (ticket 15).
  Timer? _titleSaveDebounce;

  // A text field the user has typed in keeps what they typed until it is
  // saved; until then it follows the stored task.
  bool _titleDirty = false;
  bool _descDirty = false;

  // The stored value each field showed when typing in it began: a draft that
  // reads the same is no change of the user's, whatever is stored by now.
  late String _titleBase;
  late String _descBase;

  /// The task as the provider holds it now, or `null` once it is gone.
  Map<String, dynamic>? get _task => _taskId == null
      ? null
      : widget.provider.tasks.where((t) => t['id'] == _taskId).firstOrNull;

  @override
  void initState() {
    super.initState();
    final task = _task ?? widget.task;
    _titleBase = _textOf(task, 'title');
    _descBase = _textOf(task, 'description');
    _titleController = TextEditingController(text: _titleBase);
    _descController = TextEditingController(text: _descBase);
    widget.provider.addListener(_onProviderChanged);
  }

  @override
  void dispose() {
    widget.provider.removeListener(_onProviderChanged);
    _titleSaveDebounce?.cancel();
    _saveDraftsOnClose();
    _titleController.dispose();
    _descController.dispose();
    _todoController.dispose();
    _commentController.dispose();
    super.dispose();
  }

  void _onProviderChanged() {
    if (!mounted) return;
    final task = _task;
    if (task != null) {
      if (!_titleDirty) {
        _show(_titleController, _titleBase = _textOf(task, 'title'));
      }
      if (!_descDirty) {
        _show(_descController, _descBase = _textOf(task, 'description'));
      }
    }
    setState(() {});
  }

  /// Puts [value] in a field, unless the field already reads as it: a space
  /// typed last is not stored, and must not vanish from under the cursor.
  void _show(TextEditingController field, String value) {
    if (field.text != value && field.text.trim() != value) field.text = value;
  }

  static void _logFailure(Object error) =>
      debugPrint('task save failed: $error');

  void _write(Map<String, dynamic> patch) {
    final id = _taskId;
    if (id == null || _task == null) return;
    unawaited(
      widget.provider.updateTask(id, patch).catchError(_logFailure),
    );
  }

  static String _newId() => DateTime.now().millisecondsSinceEpoch.toString();

  void _onTitleChanged(String _) {
    _titleDirty = true;
    _titleSaveDebounce?.cancel();
    _titleSaveDebounce =
        Timer(const Duration(milliseconds: 500), _saveTitle);
  }

  /// The title to write for what was typed, or `null` if there is none.
  String? _titleDraft() {
    if (!_titleDirty) return null;
    final text = _titleController.text.trim();
    return text == _titleBase.trim() ? null : text;
  }

  void _saveTitle() {
    if (!mounted || !_titleDirty) return;
    final title = _titleDraft();
    _titleDirty = false;
    if (title == null) {
      // Typed back as it was: show what is stored now.
      _onProviderChanged();
      return;
    }
    _titleBase = title;
    _write({'title': title});
  }

  /// The write for the description being typed, or `null` if there is none.
  Map<String, dynamic>? _descriptionPatch() {
    if (!_descDirty) return null;
    final text = _descController.text.trim();
    if (text == _descBase.trim()) return null;
    return {
      'description': text.isEmpty ? null : text,
      if (text.isEmpty) 'allowClearNotes': true,
    };
  }

  void _saveDescription() {
    final patch = _descriptionPatch();
    _descDirty = false;
    if (patch == null) {
      _onProviderChanged();
      return;
    }
    _descBase = _descController.text.trim();
    _write(patch);
  }

  /// Closing must not lose what was typed. The writes notify the provider's
  /// listeners, which cannot happen while the tree is being torn down, so they
  /// run right after.
  void _saveDraftsOnClose() {
    final id = _taskId;
    final title = _titleDraft();
    final description = _descriptionPatch();
    final drafts = [
      if (title != null) {'title': title},
      ?description,
    ];
    if (id == null || _task == null || drafts.isEmpty) return;
    final provider = widget.provider;
    scheduleMicrotask(() {
      for (final draft in drafts) {
        unawaited(provider.updateTask(id, draft).catchError(_logFailure));
      }
    });
  }

  /// Completed focus sessions for this task within the current week
  /// (Monday start), read from the provider's daily history records.
  int get _completedThisWeek {
    final taskId = _taskId;
    if (taskId == null) return 0;
    final now = DateTime.now();
    final monday = DateTime(now.year, now.month, now.day).subtract(Duration(days: now.weekday - 1));
    final sunday = monday.add(const Duration(days: 6));
    String fmt(DateTime d) =>
        '${d.year.toString().padLeft(4, '0')}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
    final start = fmt(monday);
    final end = fmt(sunday);

    var count = 0;
    for (final day in widget.provider.history) {
      final date = day['date'] as String? ?? '';
      if (date.compareTo(start) < 0 || date.compareTo(end) > 0) continue;
      for (final s in (day['sessions'] as List?) ?? const []) {
        if (s is Map &&
            s['type'] == 'focus' &&
            s['completed'] == true &&
            s['taskId'] == taskId) {
          count++;
        }
      }
    }
    return count;
  }

  void _addTodo() {
    final text = _todoController.text.trim();
    if (text.isEmpty) return;
    _todoController.clear();
    _write({
      'todoOps': {
        'add': [
          {'id': _newId(), 'text': text},
        ],
      },
    });
  }

  void _toggleTodo(Object? todoId, bool completed) => _write({
        'todoOps': {
          'update': [
            {'id': todoId, 'completed': completed},
          ],
        },
      });

  void _deleteTodo(Object? todoId) => _write({
        'todoOps': {
          'removeIds': [todoId],
        },
      });

  void _reorderTodos(
    List<Map<String, dynamic>> todos,
    int oldIndex,
    int newIndex,
  ) {
    // Flutter gives the index to insert before, counted with the moved item
    // still in place.
    if (newIndex == oldIndex || newIndex == oldIndex + 1) return;
    _write({
      'todoOps': {
        'reorder': {
          'movingId': todos[oldIndex]['id'],
          'targetId': newIndex < todos.length ? todos[newIndex]['id'] : null,
        },
      },
    });
  }

  void _addComment() {
    final text = _commentController.text.trim();
    if (text.isEmpty) return;
    _commentController.clear();
    _write({
      'commentOps': {
        'add': [
          {'id': _newId(), 'text': text},
        ],
      },
    });
  }

  void _deleteComment(Object? commentId) => _write({
        'commentOps': {
          'removeIds': [commentId],
        },
      });

  String _getCategoryLabel(String cat) {
    switch (cat) {
      case 'do':
        return 'Do First';
      case 'decide':
        return 'Schedule';
      case 'delegate':
        return 'Delegate';
      case 'delete':
        return 'Eliminate';
      default:
        return 'Do First';
    }
  }

  Color _getCategoryColor(String cat) {
    switch (cat) {
      case 'do':
        return AppTheme.okrOffTrack; // Red-ish
      case 'decide':
        return AppTheme.okrAtRisk; // Yellow-ish
      case 'delegate':
        return AppTheme.accentCyan; // Cyan
      case 'delete':
        return AppTheme.textMuted; // Muted Grey
      default:
        return AppTheme.okrOffTrack;
    }
  }

  /// What the sheet shows once the task has been deleted elsewhere.
  Widget _buildRemoved(BuildContext context) => Container(
        decoration: const BoxDecoration(
          color: AppTheme.bgSecondary,
          borderRadius: BorderRadius.vertical(top: Radius.circular(16)),
        ),
        padding: const EdgeInsets.all(24),
        child: SafeArea(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Text(
                'This task was removed.',
                style: TextStyle(color: AppTheme.textSecondary),
              ),
              TextButton(
                onPressed: () => Navigator.pop(context),
                child: const Text('Close', style: TextStyle(color: AppTheme.accentCyan)),
              ),
            ],
          ),
        ),
      );

  @override
  Widget build(BuildContext context) {
    final task = _task;
    if (task == null) return _buildRemoved(context);

    final category = task['category'] as String? ?? 'do';
    final keyResultId = task['keyResultId'] as String?;
    final estimate = _intOf(task['estimatedPomodoros']) ?? 1;
    final completed = _intOf(task['completedPomodoros']) ?? 0;
    final weeklyPlan = _intOf(task['weeklyPomodoroPlan']) ?? estimate;
    final todos = mapsOf(task['todos']);
    final comments = mapsOf(task['comments']);
    // Newest first; they are stored in the order they were added.
    final shownComments = List<int>.generate(comments.length, (i) => i)
      ..sort((a, b) {
        final byTime =
            _writtenAt(comments[b]).compareTo(_writtenAt(comments[a]));
        return byTime != 0 ? byTime : b.compareTo(a);
      });

    final activeCycle = widget.provider.activeCycle;
    final cycleKrs = activeCycle != null
        ? widget.provider.keyResults.where((kr) {
            final obj = widget.provider.objectives.firstWhere(
              (o) => o['id'] == kr['objectiveId'],
              orElse: () => <String, dynamic>{},
            );
            return obj['cycleId'] == activeCycle['id'];
          }).toList()
        : <Map<String, dynamic>>[];
    // A key result of another cycle stays in the list, so the picker can show it.
    final keyResultChoices = [
      ...cycleKrs,
      if (keyResultId != null && !cycleKrs.any((kr) => kr['id'] == keyResultId))
        widget.provider.keyResults
                .where((kr) => kr['id'] == keyResultId)
                .firstOrNull ??
            <String, dynamic>{'id': keyResultId, 'title': 'Linked key result'},
    ];

    return Container(
      decoration: const BoxDecoration(
        color: AppTheme.bgSecondary,
        borderRadius: BorderRadius.vertical(top: Radius.circular(16)),
      ),
      padding: EdgeInsets.only(
        bottom: MediaQuery.of(context).viewInsets.bottom,
      ),
      child: SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              // Pull bar / Close Header
              Center(
                child: Container(
                  width: 40,
                  height: 4,
                  margin: const EdgeInsets.only(bottom: 12),
                  decoration: BoxDecoration(
                    color: AppTheme.borderColor,
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Expanded(
                    child: TextField(
                      controller: _titleController,
                      style: const TextStyle(
                        fontSize: 18,
                        fontWeight: FontWeight.bold,
                        color: AppTheme.textPrimary,
                      ),
                      decoration: const InputDecoration(
                        border: InputBorder.none,
                        hintText: 'Task Title',
                        hintStyle: TextStyle(color: AppTheme.textMuted),
                      ),
                      onChanged: _onTitleChanged,
                    ),
                  ),
                  IconButton(
                    icon: const Icon(Icons.close, color: AppTheme.textSecondary),
                    onPressed: () => Navigator.pop(context),
                  ),
                ],
              ),
              const Divider(color: AppTheme.borderColor),
              const SizedBox(height: 8),

              // Scrollable content
              Flexible(
                child: SingleChildScrollView(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      // Category and KR row
                      Wrap(
                        spacing: 12,
                        runSpacing: 8,
                        alignment: WrapAlignment.start,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          // Category Selector Dropdown
                          DropdownButtonHideUnderline(
                            child: DropdownButton<String>(
                              value: category,
                              dropdownColor: AppTheme.bgTertiary,
                              icon: const Icon(Icons.arrow_drop_down, color: AppTheme.textSecondary),
                              style: TextStyle(color: _getCategoryColor(category), fontWeight: FontWeight.bold),
                              onChanged: (val) {
                                if (val != null) _write({'category': val});
                              },
                              items: ['do', 'decide', 'delegate', 'delete'].map((cat) {
                                return DropdownMenuItem<String>(
                                  value: cat,
                                  child: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      Container(
                                        width: 8,
                                        height: 8,
                                        decoration: BoxDecoration(
                                          color: _getCategoryColor(cat),
                                          shape: BoxShape.circle,
                                        ),
                                      ),
                                      const SizedBox(width: 8),
                                      Text(
                                        _getCategoryLabel(cat),
                                        style: TextStyle(color: _getCategoryColor(cat)),
                                      ),
                                    ],
                                  ),
                                );
                              }).toList(),
                            ),
                          ),

                          // Key Result Dropdown
                          if (keyResultChoices.isNotEmpty)
                            DropdownButtonHideUnderline(
                              child: DropdownButton<String?>(
                                value: keyResultId,
                                hint: const Text('🎯 Link to KR', style: TextStyle(color: AppTheme.textSecondary)),
                                dropdownColor: AppTheme.bgTertiary,
                                icon: const Icon(Icons.arrow_drop_down, color: AppTheme.textSecondary),
                                style: const TextStyle(color: AppTheme.accentCyan),
                                onChanged: (val) => _write({'keyResultId': val}),
                                items: [
                                  const DropdownMenuItem<String?>(
                                    value: null,
                                    child: Text('No Key Result', style: TextStyle(color: AppTheme.textSecondary)),
                                  ),
                                  ...keyResultChoices.map((kr) {
                                    return DropdownMenuItem<String?>(
                                      value: kr['id'] as String,
                                      child: SizedBox(
                                        width: 180,
                                        child: Text(
                                          kr['title'] as String? ?? 'Untitled KR',
                                          overflow: TextOverflow.ellipsis,
                                          style: const TextStyle(color: AppTheme.textPrimary),
                                        ),
                                      ),
                                    );
                                  }),
                                ],
                              ),
                            ),
                          
                          // Pomodoros Estimator Row
                          Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              const Text('🍅 ', style: TextStyle(fontSize: 16)),
                              IconButton(
                                icon: const Icon(Icons.remove_circle_outline, color: AppTheme.textSecondary),
                                onPressed: estimate > 1
                                    ? () => _write({'estimatedPomodoros': estimate - 1})
                                    : null,
                              ),
                              Text(
                                '$completed/$estimate',
                                style: const TextStyle(fontWeight: FontWeight.bold, color: AppTheme.textPrimary),
                              ),
                              IconButton(
                                icon: const Icon(Icons.add_circle_outline, color: AppTheme.accentCyan),
                                onPressed: estimate < 20
                                    ? () => _write({'estimatedPomodoros': estimate + 1})
                                    : null,
                              ),
                            ],
                          ),
                        ],
                      ),
                      const SizedBox(height: 16),

                      // POMODOROS THIS WEEK (P4 mirror) — completed this week /
                      // planned; "Change weekly plan" edits the weekly target.
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          // Flexible + ellipsis: the label must yield to the
                          // trailing controls on narrow phones (ticket 29).
                          const Flexible(
                            flex: 1,
                            child: Text(
                              'POMODOROS THIS WEEK',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 14, fontWeight: FontWeight.bold, color: AppTheme.textSecondary),
                            ),
                          ),
                          const SizedBox(width: 8),
                          // flex: 0 — the controls keep their intrinsic width,
                          // the label absorbs the rest.
                          if (_editingWeeklyPlan)
                            Flexible(
                              flex: 0,
                              child: Row(
                                children: [
                                IconButton(
                                  icon: const Icon(Icons.remove_circle_outline, color: AppTheme.textSecondary),
                                  visualDensity: VisualDensity.compact,
                                  onPressed: weeklyPlan > 0
                                      ? () => _write({'weeklyPomodoroPlan': weeklyPlan - 1})
                                      : null,
                                ),
                                Text(
                                  '$weeklyPlan',
                                  style: const TextStyle(fontWeight: FontWeight.bold, color: AppTheme.textPrimary),
                                ),
                                IconButton(
                                  icon: const Icon(Icons.add_circle_outline, color: AppTheme.accentCyan),
                                  visualDensity: VisualDensity.compact,
                                  onPressed: weeklyPlan < 99
                                      ? () => _write({'weeklyPomodoroPlan': weeklyPlan + 1})
                                      : null,
                                ),
                                IconButton(
                                  icon: const Icon(Icons.check, color: AppTheme.accentCyan),
                                  visualDensity: VisualDensity.compact,
                                  onPressed: () => setState(() => _editingWeeklyPlan = false),
                                ),
                              ],
                            ),
                          )
                          else
                            Flexible(
                              flex: 0,
                              child: Row(
                                children: [
                                  Text(
                                    '$_completedThisWeek / $weeklyPlan planned',
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: const TextStyle(color: AppTheme.textPrimary, fontWeight: FontWeight.w600),
                                  ),
                                TextButton(
                                  onPressed: () => setState(() => _editingWeeklyPlan = true),
                                  child: const Text('Change weekly plan', style: TextStyle(color: AppTheme.accentCyan)),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 16),

                      // Description Section
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          const Text(
                            'Description',
                            style: TextStyle(fontSize: 14, fontWeight: FontWeight.bold, color: AppTheme.textSecondary),
                          ),
                          TextButton(
                            onPressed: () {
                              if (_isEditingDesc) _saveDescription();
                              setState(() => _isEditingDesc = !_isEditingDesc);
                            },
                            child: Text(
                              _isEditingDesc ? 'Save' : 'Edit',
                              style: const TextStyle(color: AppTheme.accentCyan),
                            ),
                          ),
                        ],
                      ),
                      if (_isEditingDesc)
                        TextField(
                          controller: _descController,
                          onChanged: (_) => _descDirty = true,
                          maxLines: 4,
                          style: const TextStyle(color: AppTheme.textPrimary),
                          decoration: const InputDecoration(
                            border: OutlineInputBorder(
                              borderSide: BorderSide(color: AppTheme.borderColor),
                            ),
                            focusedBorder: OutlineInputBorder(
                              borderSide: BorderSide(color: AppTheme.accentCyan),
                            ),
                            hintText: 'Add a detailed description...',
                            hintStyle: TextStyle(color: AppTheme.textMuted),
                          ),
                        )
                      else
                        Text(
                          _descController.text.trim().isEmpty
                              ? 'No description added.'
                              : _descController.text,
                          style: TextStyle(
                            color: _descController.text.trim().isEmpty ? AppTheme.textMuted : AppTheme.textPrimary,
                            height: 1.4,
                          ),
                        ),
                      const SizedBox(height: 24),

                      // Subtasks Section
                      const Text(
                        'Subtasks',
                        style: TextStyle(fontSize: 14, fontWeight: FontWeight.bold, color: AppTheme.textSecondary),
                      ),
                      const SizedBox(height: 8),
                      // Add subtask input
                      Row(
                        children: [
                          Expanded(
                            child: TextField(
                              controller: _todoController,
                              style: const TextStyle(color: AppTheme.textPrimary),
                              decoration: const InputDecoration(
                                hintText: 'Add a subtask...',
                                hintStyle: TextStyle(color: AppTheme.textMuted),
                                isDense: true,
                              ),
                              onSubmitted: (_) => _addTodo(),
                            ),
                          ),
                          IconButton(
                            icon: const Icon(Icons.add_circle, color: AppTheme.accentCyan),
                            onPressed: _addTodo,
                          ),
                        ],
                      ),
                      const SizedBox(height: 8),
                      // Reorderable list of subtasks
                      if (todos.isNotEmpty)
                        ReorderableListView.builder(
                          // A drag counts positions in the list as it was picked
                          // up, and Flutter drops it by itself only when the list
                          // grows or shrinks. A new key drops it on a new order.
                          key: ValueKey(
                              todos.map((todo) => todo['id']).join('\u0000')),
                          shrinkWrap: true,
                          physics: const NeverScrollableScrollPhysics(),
                          itemCount: todos.length,
                          onReorder: (oldIndex, newIndex) =>
                              _reorderTodos(todos, oldIndex, newIndex),
                          itemBuilder: (context, index) {
                            final todo = todos[index];
                            final isCompleted = todo['completed'] == true;
                            return ListTile(
                              key: ValueKey(todo['id'] ?? index),
                              contentPadding: EdgeInsets.zero,
                              leading: Checkbox(
                                value: isCompleted,
                                activeColor: AppTheme.accentCyan,
                                onChanged: (val) {
                                  if (val != null) {
                                    _toggleTodo(todo['id'], val);
                                  }
                                },
                              ),
                              title: Text(
                                todo['text'] ?? '',
                                style: TextStyle(
                                  color: isCompleted ? AppTheme.textSecondary : AppTheme.textPrimary,
                                  decoration: isCompleted ? TextDecoration.lineThrough : null,
                                ),
                              ),
                              trailing: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  IconButton(
                                    icon: const Icon(Icons.delete, size: 20, color: AppTheme.textSecondary),
                                    onPressed: () => _deleteTodo(todo['id']),
                                  ),
                                  const Icon(Icons.drag_handle, color: AppTheme.textMuted),
                                ],
                              ),
                            );
                          },
                        ),
                      const SizedBox(height: 24),

                      // Comments Section
                      const Text(
                        'Comments',
                        style: TextStyle(fontSize: 14, fontWeight: FontWeight.bold, color: AppTheme.textSecondary),
                      ),
                      const SizedBox(height: 8),
                      Row(
                        children: [
                          Expanded(
                            child: TextField(
                              controller: _commentController,
                              style: const TextStyle(color: AppTheme.textPrimary),
                              decoration: const InputDecoration(
                                hintText: 'Add a comment...',
                                hintStyle: TextStyle(color: AppTheme.textMuted),
                                isDense: true,
                              ),
                              onSubmitted: (_) => _addComment(),
                            ),
                          ),
                          IconButton(
                            icon: const Icon(Icons.send, color: AppTheme.accentCyan),
                            onPressed: _addComment,
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      ListView.builder(
                        shrinkWrap: true,
                        physics: const NeverScrollableScrollPhysics(),
                        itemCount: comments.length,
                        itemBuilder: (context, index) {
                          final comment = comments[shownComments[index]];
                          final created = DateTime.tryParse(comment['createdAt'] ?? '')?.toLocal();
                          final timeStr = created != null
                              ? '${created.hour.toString().padLeft(2, '0')}:${created.minute.toString().padLeft(2, '0')}'
                              : '';
                          return Padding(
                            padding: const EdgeInsets.symmetric(vertical: 6.0),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Row(
                                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                                  children: [
                                    Expanded(
                                      child: Text(
                                        comment['text'] ?? '',
                                        style: const TextStyle(color: AppTheme.textPrimary),
                                      ),
                                    ),
                                    IconButton(
                                      icon: const Icon(Icons.delete_outline, size: 18, color: AppTheme.textMuted),
                                      onPressed: () => _deleteComment(comment['id']),
                                    ),
                                  ],
                                ),
                                if (timeStr.isNotEmpty)
                                  Text(
                                    timeStr,
                                    style: const TextStyle(fontSize: 10, color: AppTheme.textMuted),
                                  ),
                                const Divider(color: AppTheme.borderColor, height: 12),
                              ],
                            ),
                          );
                        },
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
