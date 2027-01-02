//! Rule-11 in-place Automerge mutation implementations for Tasks and Pomodoro History.

use std::collections::{HashMap, HashSet};

use automerge::transaction::{Transactable, Transaction};
use automerge::{Automerge, ObjId, ObjType, ReadDoc, Value as AmValue};
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::doc_codec::{
    assert_id_is_free, canonicalize_id, ensure_child_list,
    ensure_root_list, err, get_root_list, insert_json_elem, is_unsafe_key, json_as_i64,
    json_is_finite_number, put_json_field, put_or_update_prose, put_text_lww, read_bool, read_i64,
    read_map_to_json, read_plain_id, read_plain_str, resolve_entity_in_list, run_tx, EntityKind,
    MAX_ID_CHARS,
};

const OPTIONAL_TASK_KEYS: &[&str] = &[
    "description",
    "category",
    "dueDate",
    "keyResultId",
    "completedAt",
    "weeklyPomodoroPlan",
    "updatedAt",
];

pub fn append_task(doc: &mut Automerge, task_json: &str) -> Result<bool, String> {
    let task: JsonValue =
        serde_json::from_str(task_json).map_err(|e| err("INVALID_INPUT", e))?;
    let task_id = task
        .as_object()
        .and_then(|m| m.get("id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err("INVALID_INPUT", "Task id must be a non-empty string"))?
        .to_owned();

    let (_, changed) = run_tx(doc, "Append task", |tx| {
        let list_id = ensure_root_list(tx, "tasks")?;
        for i in 0..tx.length(&list_id) {
            if let Ok(Some((AmValue::Object(ObjType::Map), item_id))) = tx.get(&list_id, i) {
                if read_plain_id(tx, &item_id) == task_id {
                    return Ok(());
                }
            }
        }
        let clean = strip_null_optionals(&task, OPTIONAL_TASK_KEYS);
        let at = tx.length(&list_id);
        insert_json_elem(tx, &list_id, at, &clean, EntityKind::Task, 0)?;
        Ok(())
    })?;
    Ok(changed)
}

pub fn create_task_in_place(
    doc: &mut Automerge,
    input_json: &str,
    now_iso: &str,
) -> Result<String, String> {
    let input: JsonMap<String, JsonValue> =
        serde_json::from_str(input_json).map_err(|e| err("INVALID_INPUT", e))?;
    let task_id = input
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err("INVALID_INPUT", "Task id must be a non-empty string"))?
        .to_owned();
    let title = input
        .get("title")
        .and_then(|v| v.as_str())
        .ok_or_else(|| err("INVALID_INPUT", "Task title must be a string"))?
        .to_owned();

    let (created, _) = run_tx(doc, "Create task", |tx| {
        let tasks_id = ensure_root_list(tx, "tasks")?;
        assert_id_is_free(tx, &tasks_id, &task_id, "Task")?;

        let mut resolved_kr_id: Option<String> = None;
        if let Some(raw_kr) = input.get("keyResultId").and_then(|v| v.as_str()) {
            let trimmed = raw_kr.trim();
            if !trimmed.is_empty() {
                let krs_id = get_root_list(tx, "keyResults")
                    .ok_or_else(|| err("NOT_FOUND", format!("Key result not found: {raw_kr}")))?;
                let found = resolve_entity_in_list(tx, &krs_id, raw_kr, "Key result")?
                    .ok_or_else(|| err("NOT_FOUND", format!("Key result not found: {raw_kr}")))?;
                resolved_kr_id = Some(found.2);
            }
        }

        let mut task_map = JsonMap::new();
        task_map.insert("id".to_owned(), json!(task_id));
        task_map.insert("title".to_owned(), json!(title));
        if let Some(notes) = input
            .get("notes")
            .or_else(|| input.get("description"))
            .and_then(|v| v.as_str())
        {
            if !notes.is_empty() {
                task_map.insert("description".to_owned(), json!(notes));
            }
        }

        if let Some(JsonValue::Array(raw_todos)) = input.get("todos") {
            let mut seen_todo_ids = HashSet::new();
            let mut built_todos = Vec::new();
            for (idx, td) in raw_todos.iter().enumerate() {
                let td_obj = td
                    .as_object()
                    .ok_or_else(|| err("INVALID_INPUT", "Todo item must be an object"))?;
                let td_id = td_obj
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("{task_id}_todo_{idx}"));
                if !seen_todo_ids.insert(td_id.clone()) {
                    return Err(err("CONFLICT", format!("Todo ID already exists: {td_id}")));
                }
                let text = td_obj
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_owned();
                let completed = td_obj
                    .get("completed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                built_todos.push(json!({
                    "id": td_id,
                    "text": text,
                    "completed": completed,
                    "createdAt": now_iso,
                }));
            }
            if !built_todos.is_empty() {
                task_map.insert("todos".to_owned(), JsonValue::Array(built_todos));
            }
        }

        let est = input
            .get("estimatedPomodoros")
            .and_then(json_as_i64)
            .unwrap_or(1)
            .max(0);
        task_map.insert("estimatedPomodoros".to_owned(), json!(est));
        task_map.insert("completedPomodoros".to_owned(), json!(0));
        task_map.insert("isCompleted".to_owned(), json!(false));
        task_map.insert("createdAt".to_owned(), json!(now_iso));
        task_map.insert("updatedAt".to_owned(), json!(now_iso));
        let cat = input
            .get("category")
            .and_then(|v| v.as_str())
            .unwrap_or("decide");
        task_map.insert("category".to_owned(), json!(cat));
        let bucket = input
            .get("bucket")
            .and_then(|v| v.as_str())
            .unwrap_or("backlog");
        task_map.insert("bucket".to_owned(), json!(bucket));
        if let Some(due) = input.get("dueDate").and_then(|v| v.as_str()) {
            if !due.trim().is_empty() {
                task_map.insert("dueDate".to_owned(), json!(due.trim()));
            }
        }
        if let Some(kr_id) = resolved_kr_id {
            task_map.insert("keyResultId".to_owned(), json!(kr_id));
        }

        let task_val = JsonValue::Object(task_map);
        let at = tx.length(&tasks_id);
        insert_json_elem(tx, &tasks_id, at, &task_val, EntityKind::Task, 0)?;
        Ok(task_val)
    })?;

    serde_json::to_string(&created).map_err(|e| err("ENCODE_ERROR", e))
}

pub fn update_task_in_place(
    doc: &mut Automerge,
    task_id: &str,
    patch_json: &str,
    expected_updated_at: Option<&str>,
    now_iso: &str,
) -> Result<String, String> {
    let patch: JsonMap<String, JsonValue> =
        serde_json::from_str(patch_json).map_err(|e| err("INVALID_INPUT", e))?;

    let (updated, _) = run_tx(doc, "Update task", |tx| {
        let tasks_id = get_root_list(tx, "tasks")
            .ok_or_else(|| err("NOT_FOUND", format!("Task not found: {task_id}")))?;
        let (_, obj_id, resolved_id) = resolve_entity_in_list(tx, &tasks_id, task_id, "Task")?
            .ok_or_else(|| err("NOT_FOUND", format!("Task not found: {task_id}")))?;

        if let Some(expected) = expected_updated_at {
            let current = read_plain_str(tx, &obj_id, "updatedAt").unwrap_or_default();
            if current != expected {
                return Err(err(
                    "CONFLICT",
                    format!(
                        "Task \"{resolved_id}\" was modified concurrently: updatedAt is not \"{expected}\"."
                    ),
                ));
            }
        }

        let allow_clear_notes = patch
            .get("allowClearNotes")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        // `notes` or `description`: null or "" deletes description (with guard if non-empty).
        let notes_entry = patch.get("notes").or_else(|| patch.get("description"));
        if let Some(notes_val) = notes_entry {
            let existing_desc = read_plain_str(tx, &obj_id, "description").unwrap_or_default();
            match notes_val {
                JsonValue::Null => {
                    if !existing_desc.is_empty() && !allow_clear_notes {
                        return Err(err(
                            "CLEAR_NOTES_GUARD",
                            "Clearing non-empty Notes requires allowClearNotes: true.",
                        ));
                    }
                    let _ = tx.delete(&obj_id, "description");
                }
                JsonValue::String(s) => {
                    if s.is_empty() {
                        if !existing_desc.is_empty() && !allow_clear_notes {
                            return Err(err(
                                "CLEAR_NOTES_GUARD",
                                "Clearing non-empty Notes requires allowClearNotes: true.",
                            ));
                        }
                        let _ = tx.delete(&obj_id, "description");
                    } else {
                        put_or_update_prose(tx, &obj_id, "description", s)?;
                    }
                }
                _ => return Err(err("INVALID_INPUT", "notes must be a string or null")),
            }
        }

        if let Some(title) = patch.get("title").and_then(|v| v.as_str()) {
            put_or_update_prose(tx, &obj_id, "title", title)?;
        }
        if let Some(bucket) = patch.get("bucket").and_then(|v| v.as_str()) {
            put_text_lww(tx, &obj_id, "bucket", bucket)?;
        }
        if let Some(cat_val) = patch.get("category") {
            match cat_val {
                JsonValue::Null => {
                    let _ = tx.delete(&obj_id, "category");
                }
                JsonValue::String(s) => put_text_lww(tx, &obj_id, "category", s)?,
                _ => return Err(err("INVALID_INPUT", "category must be string or null")),
            }
        }
        if let Some(due_val) = patch.get("dueDate") {
            match due_val {
                JsonValue::Null => {
                    let _ = tx.delete(&obj_id, "dueDate");
                }
                JsonValue::String(s) if s.trim().is_empty() => {
                    let _ = tx.delete(&obj_id, "dueDate");
                }
                JsonValue::String(s) => put_text_lww(tx, &obj_id, "dueDate", s.trim())?,
                _ => return Err(err("INVALID_INPUT", "dueDate must be string or null")),
            }
        }
        if let Some(est_val) = patch.get("estimatedPomodoros") {
            if !json_is_finite_number(est_val) {
                return Err(err("INVALID_INPUT", "estimatedPomodoros must be a finite number"));
            }
            put_json_field(tx, &obj_id, "estimatedPomodoros", est_val, EntityKind::Task, 0)?;
        }
        if let Some(plan) = patch.get("weeklyPomodoroPlan") {
            if plan.is_null() {
                let _ = tx.delete(&obj_id, "weeklyPomodoroPlan");
            } else if plan.as_i64().is_some_and(|n| (0..=99).contains(&n)) {
                put_json_field(tx, &obj_id, "weeklyPomodoroPlan", plan, EntityKind::Task, 0)?;
            } else {
                return Err(err(
                    "INVALID_INPUT",
                    "weeklyPomodoroPlan must be a whole number from 0 to 99, or null",
                ));
            }
        }
        if let Some(kr_val) = patch.get("keyResultId") {
            match kr_val {
                JsonValue::Null => {
                    let _ = tx.delete(&obj_id, "keyResultId");
                }
                JsonValue::String(s) if s.trim().is_empty() => {
                    let _ = tx.delete(&obj_id, "keyResultId");
                }
                JsonValue::String(s) => {
                    let krs_id = get_root_list(tx, "keyResults")
                        .ok_or_else(|| err("NOT_FOUND", format!("Key result not found: {s}")))?;
                    let (_, _, resolved_kr) = resolve_entity_in_list(tx, &krs_id, s, "Key result")?
                        .ok_or_else(|| err("NOT_FOUND", format!("Key result not found: {s}")))?;
                    put_text_lww(tx, &obj_id, "keyResultId", &resolved_kr)?;
                }
                _ => return Err(err("INVALID_INPUT", "keyResultId must be string or null")),
            }
        }
        if let Some(completed) = patch.get("isCompleted").and_then(|v| v.as_bool()) {
            tx.put(&obj_id, "isCompleted", completed)
                .map_err(|e| err("WRITE_ERROR", e))?;
            if completed {
                let existing_done = read_plain_str(tx, &obj_id, "completedAt").unwrap_or_default();
                if existing_done.is_empty() {
                    put_text_lww(tx, &obj_id, "completedAt", now_iso)?;
                }
            } else {
                let _ = tx.delete(&obj_id, "completedAt");
            }
        }

        if let Some(JsonValue::Object(todo_ops)) = patch.get("todoOps") {
            apply_todo_ops(tx, &obj_id, todo_ops, now_iso)?;
        }
        if let Some(JsonValue::Object(comment_ops)) = patch.get("commentOps") {
            apply_comment_ops(tx, &obj_id, comment_ops, now_iso)?;
        }

        put_text_lww(tx, &obj_id, "updatedAt", now_iso)?;
        read_map_to_json(tx, &obj_id)
    })?;

    serde_json::to_string(&updated).map_err(|e| err("ENCODE_ERROR", e))
}

fn apply_todo_ops(
    tx: &mut Transaction<'_>,
    task_obj: &ObjId,
    ops: &JsonMap<String, JsonValue>,
    now_iso: &str,
) -> Result<(), String> {
    let todos_id = ensure_child_list(tx, task_obj, "todos")?;

    // 1. removeIds
    if let Some(JsonValue::Array(remove_ids)) = ops.get("removeIds") {
        for req in remove_ids {
            if let Some(req_id) = req.as_str() {
                if let Some((idx, _, _)) = resolve_entity_in_list(tx, &todos_id, req_id, "Todo")? {
                    tx.delete(&todos_id, idx)
                        .map_err(|e| err("WRITE_ERROR", e))?;
                }
            }
        }
    }

    // 2. toggleIds
    if let Some(JsonValue::Array(toggle_ids)) = ops.get("toggleIds") {
        for req in toggle_ids {
            let req_id = req
                .as_str()
                .ok_or_else(|| err("INVALID_INPUT", "toggleIds must contain strings"))?;
            let (_, td_obj, _) = resolve_entity_in_list(tx, &todos_id, req_id, "Todo")?
                .ok_or_else(|| err("NOT_FOUND", format!("Todo not found: {req_id}")))?;
            let cur = read_bool(tx, &td_obj, "completed").unwrap_or(false);
            tx.put(&td_obj, "completed", !cur)
                .map_err(|e| err("WRITE_ERROR", e))?;
        }
    }

    // 3. update
    if let Some(JsonValue::Array(updates)) = ops.get("update") {
        for upd in updates {
            let obj = upd
                .as_object()
                .ok_or_else(|| err("INVALID_INPUT", "todoOps.update entries must be objects"))?;
            let req_id = obj
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| err("INVALID_INPUT", "todoOps.update entry missing id"))?;
            let (_, td_obj, _) = resolve_entity_in_list(tx, &todos_id, req_id, "Todo")?
                .ok_or_else(|| err("NOT_FOUND", format!("Todo not found: {req_id}")))?;
            if let Some(text) = obj.get("text").and_then(|v| v.as_str()) {
                put_or_update_prose(tx, &td_obj, "text", text)?;
            }
            if let Some(done) = obj.get("completed").and_then(|v| v.as_bool()) {
                tx.put(&td_obj, "completed", done)
                    .map_err(|e| err("WRITE_ERROR", e))?;
            }
        }
    }

    // 4. add
    if let Some(JsonValue::Array(adds)) = ops.get("add") {
        for (idx, item) in adds.iter().enumerate() {
            let obj = item
                .as_object()
                .ok_or_else(|| err("INVALID_INPUT", "todoOps.add entries must be objects"))?;
            let todo_id = obj
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("todo_{now_iso}_{idx}"));
            assert_id_is_free(tx, &todos_id, &todo_id, "Todo")?;
            let text = obj.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let completed = obj
                .get("completed")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let td = json!({
                "id": todo_id,
                "text": text,
                "completed": completed,
                "createdAt": now_iso,
            });
            let at = tx.length(&todos_id);
            insert_json_elem(tx, &todos_id, at, &td, EntityKind::Todo, 0)?;
        }
    }

    // 5. reorder: { movingId, targetId } matching Desktop reorderTodoItems. A
    // null or missing target moves the todo to the end.
    if let Some(JsonValue::Object(reorder)) = ops.get("reorder") {
        let id_of = |key: &str| reorder.get(key).and_then(|v| v.as_str()).unwrap_or("");
        let moving_id = id_of("movingId");
        let target_id = id_of("targetId");
        let to_end = matches!(reorder.get("targetId"), None | Some(JsonValue::Null));
        if !moving_id.is_empty() && (to_end || !target_id.is_empty()) {
            if let Some((moving_idx, moving_obj, resolved_moving)) =
                resolve_entity_in_list(tx, &todos_id, moving_id, "Todo")?
            {
                let target = if to_end {
                    None
                } else {
                    resolve_entity_in_list(tx, &todos_id, target_id, "Todo")?
                        .map(|(_, _, resolved)| resolved)
                        .filter(|resolved| *resolved != resolved_moving)
                };
                let moves = match &target {
                    Some(_) => true,
                    None => to_end && moving_idx + 1 < tx.length(&todos_id),
                };
                if moves {
                    let moving_snapshot = read_map_to_json(tx, &moving_obj)?;
                    tx.delete(&todos_id, moving_idx)
                        .map_err(|e| err("WRITE_ERROR", e))?;
                    // Re-resolve the target AFTER the deletion, which may have shifted it.
                    let at = match &target {
                        Some(target) => resolve_entity_in_list(tx, &todos_id, target, "Todo")?
                            .map(|(index, _, _)| index),
                        None => None,
                    };
                    let at = at.unwrap_or_else(|| tx.length(&todos_id));
                    insert_json_elem(tx, &todos_id, at, &moving_snapshot, EntityKind::Todo, 0)?;
                }
            }
        }
    }

    Ok(())
}

fn apply_comment_ops(
    tx: &mut Transaction<'_>,
    task_obj: &ObjId,
    ops: &JsonMap<String, JsonValue>,
    now_iso: &str,
) -> Result<(), String> {
    let comments_id = ensure_child_list(tx, task_obj, "comments")?;

    if let Some(JsonValue::Array(remove_ids)) = ops.get("removeIds") {
        for req in remove_ids {
            if let Some(req_id) = req.as_str() {
                if let Some((idx, _, _)) =
                    resolve_entity_in_list(tx, &comments_id, req_id, "Comment")?
                {
                    tx.delete(&comments_id, idx)
                        .map_err(|e| err("WRITE_ERROR", e))?;
                }
            }
        }
    }

    if let Some(JsonValue::Array(updates)) = ops.get("update") {
        for upd in updates {
            let obj = upd
                .as_object()
                .ok_or_else(|| err("INVALID_INPUT", "commentOps.update entries must be objects"))?;
            let req_id = obj
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| err("INVALID_INPUT", "commentOps.update entry missing id"))?;
            let (_, cm_obj, _) = resolve_entity_in_list(tx, &comments_id, req_id, "Comment")?
                .ok_or_else(|| err("NOT_FOUND", format!("Comment not found: {req_id}")))?;
            if let Some(text) = obj.get("text").and_then(|v| v.as_str()) {
                put_or_update_prose(tx, &cm_obj, "text", text)?;
            }
        }
    }

    if let Some(JsonValue::Array(adds)) = ops.get("add") {
        for (idx, item) in adds.iter().enumerate() {
            let obj = item
                .as_object()
                .ok_or_else(|| err("INVALID_INPUT", "commentOps.add entries must be objects"))?;
            let cm_id = obj
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("comment_{now_iso}_{idx}"));
            assert_id_is_free(tx, &comments_id, &cm_id, "Comment")?;
            let text = obj.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let cm = json!({
                "id": cm_id,
                "text": text,
                "createdAt": now_iso,
            });
            let at = tx.length(&comments_id);
            insert_json_elem(tx, &comments_id, at, &cm, EntityKind::Comment, 0)?;
        }
    }

    Ok(())
}

fn non_blank_id(obj: &JsonMap<String, JsonValue>) -> Option<&str> {
    obj.get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
}

fn append_clean_task(
    tx: &mut Transaction<'_>,
    tasks_id: &ObjId,
    obj: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    let clean = strip_null_optionals(&JsonValue::Object(obj.clone()), OPTIONAL_TASK_KEYS);
    let at = tx.length(tasks_id);
    insert_json_elem(tx, tasks_id, at, &clean, EntityKind::Task, 0)
}

/// Rule-11 UI diff applicator: diffs `next_tasks` against `prev_tasks` (never
/// against the live doc!) per field so concurrent writes from Desktop/sync on
/// unchanged fields or newly added tasks are preserved. Records are told apart
/// by `id` only (`legacy_ids` gives every record one): a change to a record the
/// screen holds without one is refused, and nothing is written.
pub fn apply_tasks_diff_in_place(
    doc: &mut Automerge,
    prev_tasks_json: &str,
    next_tasks_json: &str,
) -> Result<bool, String> {
    let prev_list: Vec<JsonValue> =
        serde_json::from_str(prev_tasks_json).map_err(|e| err("INVALID_INPUT", e))?;
    let next_list: Vec<JsonValue> =
        serde_json::from_str(next_tasks_json).map_err(|e| err("INVALID_INPUT", e))?;

    let change = list_change(&prev_list, &next_list, "task")?;
    if change.is_empty() {
        return Ok(false);
    }

    let (_, changed) = run_tx(doc, "Update tasks in place", |tx| {
        let tasks_id = ensure_root_list(tx, "tasks")?;
        apply_list_change(
            tx,
            &tasks_id,
            &change,
            EntityKind::Task,
            diff_task_fields,
            append_clean_task,
        )
    })?;

    Ok(changed)
}

type Record = JsonMap<String, JsonValue>;

/// What the screen changed between the list it read and the list it wants.
struct ListChange<'a> {
    removed: Vec<&'a str>,
    /// `(id, as read, as wanted)`
    edited: Vec<(&'a str, &'a Record, &'a Record)>,
    added: Vec<(&'a str, &'a Record)>,
    /// The wanted order of the ids, when the records kept were moved around.
    order: Option<Vec<String>>,
}

impl ListChange<'_> {
    fn is_empty(&self) -> bool {
        self.removed.is_empty()
            && self.edited.is_empty()
            && self.added.is_empty()
            && self.order.is_none()
    }
}

/// The records of a screen list: those with an id, and the rest.
fn split_by_id(list: &[JsonValue]) -> (Vec<(&str, &Record)>, Vec<&Record>) {
    let mut keyed = Vec::new();
    let mut bare = Vec::new();
    for record in list.iter().filter_map(JsonValue::as_object) {
        match non_blank_id(record) {
            Some(id) => keyed.push((id, record)),
            None => bare.push(record),
        }
    }
    (keyed, bare)
}

fn list_change<'a>(
    prev: &'a [JsonValue],
    next: &'a [JsonValue],
    what: &str,
) -> Result<ListChange<'a>, String> {
    let (prev_keyed, prev_bare) = split_by_id(prev);
    let (next_keyed, next_bare) = split_by_id(next);
    if prev_bare != next_bare {
        return Err(err(
            "MISSING_ID",
            format!("A {what} with no id was changed. Reload and try again."),
        ));
    }

    let read_by_id: HashMap<&str, &Record> = prev_keyed.iter().copied().collect();
    let wanted_ids: HashSet<&str> = next_keyed.iter().map(|(id, _)| *id).collect();
    let removed = prev_keyed
        .iter()
        .map(|(id, _)| *id)
        .filter(|id| !wanted_ids.contains(id))
        .collect();
    let mut edited = Vec::new();
    let mut added = Vec::new();
    for &(id, wanted) in &next_keyed {
        match read_by_id.get(id) {
            Some(&read) if read != wanted => edited.push((id, read, wanted)),
            Some(_) => {}
            None => added.push((id, wanted)),
        }
    }
    let kept_before = prev_keyed
        .iter()
        .map(|(id, _)| *id)
        .filter(|id| wanted_ids.contains(id));
    let kept_after = next_keyed
        .iter()
        .map(|(id, _)| *id)
        .filter(|id| read_by_id.contains_key(id));
    let order = (!kept_before.eq(kept_after))
        .then(|| next_keyed.iter().map(|(id, _)| (*id).to_owned()).collect());

    Ok(ListChange {
        removed,
        edited,
        added,
        order,
    })
}

/// Each record of a doc list by the id stored on it, and by the shortened form
/// of a very long one (`canonicalize_id`), which the screen may hold instead.
fn objects_by_id<D: ReadDoc>(doc: &D, list_id: &ObjId) -> HashMap<String, ObjId> {
    let mut found = HashMap::new();
    let mut shortened = Vec::new();
    for item in doc.list_range(list_id, ..) {
        let obj = item.id();
        if !matches!(item.value.into_value(), AmValue::Object(ObjType::Map)) {
            continue;
        }
        let id = read_plain_id(doc, &obj);
        if id.is_empty() {
            continue;
        }
        let short = canonicalize_id(&id, MAX_ID_CHARS);
        if short != id {
            shortened.push((short, obj.clone()));
        }
        found.entry(id).or_insert(obj);
    }
    for (short, obj) in shortened {
        found.entry(short).or_insert(obj);
    }
    found
}

/// Writes `change` into a doc list, touching only the records it names.
fn apply_list_change(
    tx: &mut Transaction<'_>,
    list_id: &ObjId,
    change: &ListChange<'_>,
    kind: EntityKind,
    mut patch: impl FnMut(&mut Transaction<'_>, &ObjId, &Record, &Record) -> Result<(), String>,
    mut append: impl FnMut(&mut Transaction<'_>, &ObjId, &Record) -> Result<(), String>,
) -> Result<(), String> {
    let mut present = objects_by_id(tx, list_id);

    let gone: HashSet<ObjId> = change
        .removed
        .iter()
        .filter_map(|id| present.remove(*id))
        .collect();
    if !gone.is_empty() {
        let at: Vec<usize> = tx
            .list_range(list_id, ..)
            .filter(|item| gone.contains(&item.id()))
            .map(|item| item.index)
            .collect();
        for index in at.into_iter().rev() {
            tx.delete(list_id, index)
                .map_err(|e| err("WRITE_ERROR", e))?;
        }
    }

    for &(id, read, wanted) in &change.edited {
        match present.get(id) {
            Some(obj) => patch(tx, obj, read, wanted)?,
            // Deleted elsewhere: the edit wins and brings it back.
            None => append(tx, list_id, wanted)?,
        }
    }

    let mut appended = HashSet::new();
    for &(id, wanted) in &change.added {
        if !present.contains_key(id) && appended.insert(id) {
            append(tx, list_id, wanted)?;
        }
    }

    if let Some(order) = &change.order {
        reorder_list_by_ids(tx, list_id, order, kind)?;
    }
    Ok(())
}

fn diff_task_fields(
    tx: &mut Transaction<'_>,
    doc_obj: &ObjId,
    prev_obj: &JsonMap<String, JsonValue>,
    next_obj: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    // Keys removed from next_obj that existed in prev_obj -> delete on doc
    // (for todos/comments, diff-remove only locally deleted IDs so concurrent remote items survive).
    for key in prev_obj.keys() {
        if is_unsafe_key(key) {
            continue;
        }
        if !next_obj.contains_key(key) {
            if key == "todos" {
                if let Some(JsonValue::Array(prev_arr)) = prev_obj.get("todos") {
                    diff_id_sublist(tx, doc_obj, "todos", prev_arr, &[], EntityKind::Todo)?;
                    continue;
                }
            }
            if key == "comments" {
                if let Some(JsonValue::Array(prev_arr)) = prev_obj.get("comments") {
                    diff_id_sublist(tx, doc_obj, "comments", prev_arr, &[], EntityKind::Comment)?;
                    continue;
                }
            }
            let _ = tx.delete(doc_obj, key.as_str());
        }
    }

    // Keys changed or added in next_obj vs prev_obj
    for (key, next_val) in next_obj {
        if is_unsafe_key(key) {
            continue;
        }
        if prev_obj.get(key) == Some(next_val) {
            continue;
        }
        if key == "todos" {
            let prev_slice: &[JsonValue] = match prev_obj.get("todos") {
                Some(JsonValue::Array(a)) => a.as_slice(),
                _ => &[],
            };
            match next_val {
                JsonValue::Array(next_arr) => {
                    diff_id_sublist(tx, doc_obj, "todos", prev_slice, next_arr, EntityKind::Todo)?;
                    continue;
                }
                JsonValue::Null => {
                    if !prev_slice.is_empty() {
                        diff_id_sublist(tx, doc_obj, "todos", prev_slice, &[], EntityKind::Todo)?;
                    }
                    continue;
                }
                _ => {}
            }
        }
        if key == "comments" {
            let prev_slice: &[JsonValue] = match prev_obj.get("comments") {
                Some(JsonValue::Array(a)) => a.as_slice(),
                _ => &[],
            };
            match next_val {
                JsonValue::Array(next_arr) => {
                    diff_id_sublist(
                        tx,
                        doc_obj,
                        "comments",
                        prev_slice,
                        next_arr,
                        EntityKind::Comment,
                    )?;
                    continue;
                }
                JsonValue::Null => {
                    if !prev_slice.is_empty() {
                        diff_id_sublist(
                            tx,
                            doc_obj,
                            "comments",
                            prev_slice,
                            &[],
                            EntityKind::Comment,
                        )?;
                    }
                    continue;
                }
                _ => {}
            }
        }
        if next_val.is_null() && OPTIONAL_TASK_KEYS.contains(&key.as_str()) {
            let _ = tx.delete(doc_obj, key.as_str());
            continue;
        }
        if key == "completedPomodoros" {
            if let Some(counted) = next_val.as_f64() {
                // Apply how far the screen moved the count to what the doc
                // holds: sync may have raised it since the screen last loaded.
                let shown = prev_obj.get(key).and_then(JsonValue::as_f64).unwrap_or(0.0);
                let stored = read_i64(tx, doc_obj, key.as_str()).unwrap_or(0);
                let count = stored.saturating_add((counted - shown) as i64).max(0);
                put_json_field(tx, doc_obj, key, &json!(count), EntityKind::Task, 0)?;
                continue;
            }
        }
        put_json_field(tx, doc_obj, key, next_val, EntityKind::Task, 0)?;
    }

    Ok(())
}

fn diff_child_fields(
    tx: &mut Transaction<'_>,
    doc_item: &ObjId,
    prev_m: &JsonMap<String, JsonValue>,
    next_m: &JsonMap<String, JsonValue>,
    elem_kind: EntityKind,
) -> Result<(), String> {
    for (k, v) in next_m {
        if is_unsafe_key(k) {
            continue;
        }
        if prev_m.get(k) != Some(v) {
            put_json_field(tx, doc_item, k, v, elem_kind, 0)?;
        }
    }
    for k in prev_m.keys() {
        if is_unsafe_key(k) {
            continue;
        }
        if !next_m.contains_key(k) {
            let _ = tx.delete(doc_item, k.as_str());
        }
    }
    Ok(())
}

fn diff_id_sublist(
    tx: &mut Transaction<'_>,
    parent_obj: &ObjId,
    list_key: &str,
    prev_arr: &[JsonValue],
    next_arr: &[JsonValue],
    elem_kind: EntityKind,
) -> Result<(), String> {
    let what = if elem_kind == EntityKind::Todo {
        "todo"
    } else {
        "comment"
    };
    let change = list_change(prev_arr, next_arr, what)?;
    if change.is_empty() {
        return Ok(());
    }

    let list_id = match tx.get(parent_obj, list_key) {
        Ok(Some((AmValue::Object(ObjType::List), id))) => id,
        // Nothing to remove or move in a list that is not there.
        _ if change.edited.is_empty() && change.added.is_empty() => return Ok(()),
        _ => ensure_child_list(tx, parent_obj, list_key)?,
    };
    apply_list_change(
        tx,
        &list_id,
        &change,
        elem_kind,
        |tx, item, read, wanted| diff_child_fields(tx, item, read, wanted, elem_kind),
        |tx, list_id, wanted| {
            let at = tx.length(list_id);
            let wanted = JsonValue::Object(wanted.clone());
            insert_json_elem(tx, list_id, at, &wanted, elem_kind, 0)
        },
    )
}

/// The list positions of the longest run of `ranked` (list position, rank)
/// whose ranks rise strictly: of several, the one that ends earliest, each step
/// back taken to the earliest record that allows it.
fn longest_rising_run(ranked: &[(usize, usize)]) -> HashSet<usize> {
    // piles[n] holds, in list order, every record ending a run of n + 1. Their
    // ranks never rise, so each pile's last rank is its lowest.
    let mut piles: Vec<Vec<usize>> = Vec::new();
    let mut before: Vec<Option<usize>> = vec![None; ranked.len()];
    for (k, &(_, rank)) in ranked.iter().enumerate() {
        let length = piles.partition_point(|pile| ranked[pile[pile.len() - 1]].1 < rank);
        if let Some(pile) = length.checked_sub(1).map(|shorter| &piles[shorter]) {
            before[k] = Some(pile[pile.partition_point(|&j| ranked[j].1 >= rank)]);
        }
        if length == piles.len() {
            piles.push(Vec::new());
        }
        piles[length].push(k);
    }

    let mut run = HashSet::new();
    let mut step = piles.last().map(|pile| pile[0]);
    while let Some(k) = step {
        run.insert(ranked[k].0);
        step = before[k];
    }
    run
}

/// Minimal-move Rule-11 reorder: the longest run of records already in order
/// stays, and only the others are deleted and reinserted, so every untouched
/// record keeps its Automerge ObjId and `ObjType::Text` history.
fn reorder_list_by_ids(
    tx: &mut Transaction<'_>,
    list_id: &ObjId,
    desired_order: &[String],
    elem_kind: EntityKind,
) -> Result<(), String> {
    let mut rank_by_key: HashMap<String, usize> = HashMap::new();
    for (idx, id) in desired_order.iter().enumerate() {
        rank_by_key.entry(id.clone()).or_insert(idx);
    }
    // Shortened forms come second, so none can take the place of a real id.
    for (idx, id) in desired_order.iter().enumerate() {
        rank_by_key
            .entry(canonicalize_id(id, MAX_ID_CHARS))
            .or_insert(idx);
    }

    let elements: Vec<Option<ObjId>> = tx
        .list_range(list_id, ..)
        .map(|item| {
            let obj = item.id();
            matches!(item.value.into_value(), AmValue::Object(ObjType::Map)).then_some(obj)
        })
        .collect();
    // Each element's place in `desired_order`; `None` if it is not named there.
    let ranks: Vec<Option<usize>> = elements
        .iter()
        .map(|element| {
            let raw_id = read_plain_id(tx, element.as_ref()?);
            rank_by_key
                .get(&raw_id)
                .or_else(|| rank_by_key.get(&canonicalize_id(&raw_id, MAX_ID_CHARS)))
                .copied()
        })
        .collect();
    let ranked: Vec<(usize, usize)> = ranks
        .iter()
        .enumerate()
        .filter_map(|(at, rank)| rank.map(|rank| (at, rank)))
        .collect();
    if ranked.windows(2).all(|w| w[0].1 < w[1].1) {
        return Ok(());
    }

    let stays = longest_rising_run(&ranked);
    let moves = |at: usize| ranks[at].is_some() && !stays.contains(&at);
    let mut moved: Vec<(usize, JsonValue)> = Vec::new();
    for (at, element) in elements.iter().enumerate() {
        if let (Some(obj), Some(rank), true) = (element, ranks[at], moves(at)) {
            moved.push((rank, read_map_to_json(tx, obj)?));
        }
    }
    for at in (0..elements.len()).rev().filter(|&at| moves(at)) {
        tx.delete(list_id, at).map_err(|e| err("WRITE_ERROR", e))?;
    }

    // Each moved record goes in front of the first record that ranks after it,
    // records that are not named staying where they are. One pass: what stayed
    // is already in rank order.
    moved.sort_by_key(|(rank, _)| *rank);
    let mut moved = moved.into_iter().peekable();
    let mut at = 0;
    for (_, rank) in ranks.iter().enumerate().filter(|(old, _)| !moves(*old)) {
        if let Some(rank) = rank {
            while let Some((_, record)) = moved.next_if(|(wanted, _)| wanted < rank) {
                insert_json_elem(tx, list_id, at, &record, elem_kind, 0)?;
                at += 1;
            }
        }
        at += 1;
    }
    for (_, record) in moved {
        insert_json_elem(tx, list_id, at, &record, elem_kind, 0)?;
        at += 1;
    }

    Ok(())
}

pub fn toggle_tasks_completion_in_place(
    doc: &mut Automerge,
    task_ids: &[String],
    completed: bool,
    now_iso: &str,
) -> Result<bool, String> {
    if task_ids.is_empty() {
        return Ok(false);
    }
    let id_set: HashSet<&str> = task_ids.iter().map(String::as_str).collect();
    let msg = if completed {
        "Complete tasks"
    } else {
        "Reopen tasks"
    };
    let (_, changed) = run_tx(doc, msg, |tx| {
        let Some(tasks_id) = get_root_list(tx, "tasks") else {
            return Ok(());
        };
        for i in 0..tx.length(&tasks_id) {
            if let Ok(Some((AmValue::Object(ObjType::Map), item_id))) = tx.get(&tasks_id, i) {
                let id = read_plain_id(tx, &item_id);
                if id.is_empty() || !id_set.contains(id.as_str()) {
                    continue;
                }
                tx.put(&item_id, "isCompleted", completed)
                    .map_err(|e| err("WRITE_ERROR", e))?;
                if completed {
                    put_text_lww(tx, &item_id, "completedAt", now_iso)?;
                } else {
                    let _ = tx.delete(&item_id, "completedAt");
                }
                put_text_lww(tx, &item_id, "updatedAt", now_iso)?;
            }
        }
        Ok(())
    })?;
    Ok(changed)
}

pub fn delete_task_in_place(
    doc: &mut Automerge,
    task_id: &str,
    refuse_with_history: bool,
) -> Result<String, String> {
    let (deleted_id, _) = run_tx(doc, "Delete task", |tx| {
        let tasks_id = get_root_list(tx, "tasks")
            .ok_or_else(|| err("NOT_FOUND", format!("Task not found: {task_id}")))?;
        let (idx, obj_id, resolved_id) = resolve_entity_in_list(tx, &tasks_id, task_id, "Task")?
            .ok_or_else(|| err("NOT_FOUND", format!("Task not found: {task_id}")))?;

        if refuse_with_history {
            let completed_pomos = read_i64(tx, &obj_id, "completedPomodoros").unwrap_or(0);
            let mut has_session = false;
            if let Some(history_id) = get_root_list(tx, "history") {
                'outer: for h_idx in 0..tx.length(&history_id) {
                    if let Ok(Some((AmValue::Object(ObjType::Map), day_id))) =
                        tx.get(&history_id, h_idx)
                    {
                        if let Ok(Some((AmValue::Object(ObjType::List), sess_id))) =
                            tx.get(&day_id, "sessions")
                        {
                            for s_idx in 0..tx.length(&sess_id) {
                                if let Ok(Some((AmValue::Object(ObjType::Map), s_obj))) =
                                    tx.get(&sess_id, s_idx)
                                {
                                    if read_plain_str(tx, &s_obj, "taskId").as_deref()
                                        == Some(resolved_id.as_str())
                                    {
                                        has_session = true;
                                        break 'outer;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if completed_pomos > 0 || has_session {
                return Err(err(
                    "TASK_HAS_HISTORY",
                    format!(
                        "Cannot delete task \"{resolved_id}\" because it has logged Pomodoro focus history."
                    ),
                ));
            }
        }

        tx.delete(&tasks_id, idx)
            .map_err(|e| err("WRITE_ERROR", e))?;
        Ok(resolved_id)
    })?;

    Ok(json!({ "deleted": true, "taskId": deleted_id }).to_string())
}

pub fn assign_task_key_results_in_place(
    doc: &mut Automerge,
    assignments_json: &str,
    only_unlinked_for_cycle_id: Option<&str>,
    strict: bool,
    now_iso: &str,
) -> Result<String, String> {
    let assignments: JsonMap<String, JsonValue> =
        serde_json::from_str(assignments_json).map_err(|e| err("INVALID_INPUT", e))?;

    let (result_val, _) = run_tx(doc, "Assign tasks to key results", |tx| {
        let mut updated_task_ids: Vec<String> = Vec::new();
        let mut skipped: Vec<JsonValue> = Vec::new();

        let mut cycle_kr_ids: HashSet<String> = HashSet::new();
        if let Some(cycle_req) = only_unlinked_for_cycle_id {
            let cycles_id = get_root_list(tx, "cycles")
                .ok_or_else(|| err("NOT_FOUND", format!("Cycle not found: {cycle_req}")))?;
            let (_, _, resolved_cycle_id) =
                resolve_entity_in_list(tx, &cycles_id, cycle_req, "Cycle")?
                    .ok_or_else(|| err("NOT_FOUND", format!("Cycle not found: {cycle_req}")))?;

            let mut obj_ids = HashSet::new();
            if let Some(objs_id) = get_root_list(tx, "objectives") {
                for i in 0..tx.length(&objs_id) {
                    if let Ok(Some((AmValue::Object(ObjType::Map), o_obj))) = tx.get(&objs_id, i) {
                        if read_plain_str(tx, &o_obj, "cycleId").as_deref()
                            == Some(resolved_cycle_id.as_str())
                        {
                            let oid = read_plain_id(tx, &o_obj);
                            if !oid.is_empty() {
                                obj_ids.insert(oid);
                            }
                        }
                    }
                }
            }
            if let Some(krs_id) = get_root_list(tx, "keyResults") {
                for i in 0..tx.length(&krs_id) {
                    if let Ok(Some((AmValue::Object(ObjType::Map), kr_obj))) = tx.get(&krs_id, i) {
                        if let Some(oid) = read_plain_str(tx, &kr_obj, "objectiveId") {
                            if obj_ids.contains(&oid) {
                                let kid = read_plain_id(tx, &kr_obj);
                                if !kid.is_empty() {
                                    cycle_kr_ids.insert(kid);
                                }
                            }
                        }
                    }
                }
            }
        }

        let tasks_opt = get_root_list(tx, "tasks");
        let krs_opt = get_root_list(tx, "keyResults");

        for (raw_task_id, raw_kr_val) in &assignments {
            let resolved_task = match &tasks_opt {
                Some(tasks_id) => resolve_entity_in_list(tx, tasks_id, raw_task_id, "Task")?,
                None => None,
            };
            let Some((_, task_obj, resolved_task_id)) = resolved_task else {
                if strict {
                    return Err(err("NOT_FOUND", format!("Task not found: {raw_task_id}")));
                }
                skipped.push(json!({ "taskId": raw_task_id, "reason": "Task not found" }));
                continue;
            };

            let raw_kr_str = match raw_kr_val {
                JsonValue::Null => "",
                JsonValue::String(s) => s.trim(),
                _ => {
                    return Err(err(
                        "INVALID_INPUT",
                        format!("Assignment value for task \"{raw_task_id}\" must be string or null"),
                    ));
                }
            };
            let mut resolved_kr_id = String::new();
            if !raw_kr_str.is_empty() {
                let found_kr = match &krs_opt {
                    Some(krs_id) => resolve_entity_in_list(tx, krs_id, raw_kr_str, "Key result")?,
                    None => None,
                };
                match found_kr {
                    None => {
                        if strict {
                            return Err(err(
                                "NOT_FOUND",
                                format!("Key result not found: {raw_kr_str}"),
                            ));
                        }
                        if only_unlinked_for_cycle_id.is_some() {
                            skipped.push(json!({
                                "taskId": resolved_task_id,
                                "reason": format!("Key result not found: {raw_kr_str}"),
                            }));
                            continue;
                        }
                        resolved_kr_id = raw_kr_str.to_owned();
                    }
                    Some((_, _, kr_id)) => {
                        if let Some(cycle_req) = only_unlinked_for_cycle_id {
                            if !cycle_kr_ids.contains(&kr_id) {
                                return Err(err(
                                    "CYCLE_MISMATCH",
                                    format!(
                                        "Target key result \"{kr_id}\" does not belong to cycle \"{cycle_req}\"."
                                    ),
                                ));
                            }
                        }
                        resolved_kr_id = kr_id;
                    }
                }
            }

            let current_kr_id = read_plain_str(tx, &task_obj, "keyResultId").unwrap_or_default();
            if let Some(cycle_req) = only_unlinked_for_cycle_id {
                if !current_kr_id.is_empty()
                    && cycle_kr_ids.contains(&current_kr_id)
                    && current_kr_id != resolved_kr_id
                {
                    if strict {
                        return Err(err(
                            "ALREADY_LINKED",
                            format!(
                                "Task \"{resolved_task_id}\" is already linked to a key result in cycle \"{cycle_req}\"."
                            ),
                        ));
                    }
                    skipped.push(json!({
                        "taskId": resolved_task_id,
                        "reason": "Already linked to a key result in this cycle",
                    }));
                    continue;
                }
            }

            if resolved_kr_id.is_empty() {
                let _ = tx.delete(&task_obj, "keyResultId");
            } else {
                put_text_lww(tx, &task_obj, "keyResultId", &resolved_kr_id)?;
            }
            put_text_lww(tx, &task_obj, "updatedAt", now_iso)?;
            updated_task_ids.push(resolved_task_id);
        }

        Ok(json!({
            "updatedTaskIds": updated_task_ids,
            "skippedTaskIds": skipped,
        }))
    })?;

    Ok(result_val.to_string())
}

/// Atomically updates an active focus task (`completedPomodoros += 1`, auto-completing
/// with `isCompleted = true` & `completedAt = now_iso` when reaching `max(1, est)`) AND
/// appends the session into `history[date_key]`.
///
/// If the task was deleted while the timer ran, history is still recorded (never lost).
/// If `session.type != "focus"`, only the session entry is appended (no task/total bump).
pub fn complete_pomodoro_atomic(
    doc: &mut Automerge,
    task_id: Option<&str>,
    session_json: &str,
    date_key: &str,
    focus_minutes: i64,
    now_iso: &str,
) -> Result<String, String> {
    let session: JsonValue =
        serde_json::from_str(session_json).map_err(|e| err("INVALID_INPUT", e))?;
    let is_focus = session
        .as_object()
        .and_then(|m| m.get("type"))
        .and_then(|v| v.as_str())
        == Some("focus");

    let (result_val, _) = run_tx(doc, "Complete pomodoro", |tx| {
        let mut updated_task: Option<JsonValue> = None;

        if is_focus {
            if let Some(tid) = task_id.map(str::trim).filter(|s| !s.is_empty()) {
                if let Some(tasks_id) = get_root_list(tx, "tasks") {
                    // Never discard completed focus history if taskId is missing,
                    // synthetic, or ambiguous — skip task update and still log history.
                    if let Ok(Some((_, t_obj, _))) =
                        resolve_entity_in_list(tx, &tasks_id, tid, "Task")
                    {
                        let prev_completed =
                            read_i64(tx, &t_obj, "completedPomodoros").unwrap_or(0).max(0);
                        let new_completed = prev_completed.saturating_add(1);
                        let est = read_i64(tx, &t_obj, "estimatedPomodoros")
                            .unwrap_or(1)
                            .max(1);
                        let was_done = read_bool(tx, &t_obj, "isCompleted").unwrap_or(false);

                        tx.put(&t_obj, "completedPomodoros", new_completed)
                            .map_err(|e| err("WRITE_ERROR", e))?;
                        if !was_done && new_completed >= est {
                            tx.put(&t_obj, "isCompleted", true)
                                .map_err(|e| err("WRITE_ERROR", e))?;
                            let existing_done =
                                read_plain_str(tx, &t_obj, "completedAt").unwrap_or_default();
                            if existing_done.is_empty() {
                                put_text_lww(tx, &t_obj, "completedAt", now_iso)?;
                            }
                        }
                        put_text_lww(tx, &t_obj, "updatedAt", now_iso)?;
                        updated_task = Some(read_map_to_json(tx, &t_obj)?);
                    }
                }
            }
        }

        append_session_in_tx(tx, &session, date_key, focus_minutes)?;
        Ok(json!({ "task": updated_task }))
    })?;

    Ok(result_val.to_string())
}

pub fn record_session_in_history(
    doc: &mut Automerge,
    session_json: &str,
    date_key: &str,
    focus_minutes: i64,
) -> Result<bool, String> {
    let session: JsonValue =
        serde_json::from_str(session_json).map_err(|e| err("INVALID_INPUT", e))?;
    let (_, changed) = run_tx(doc, "Record session", |tx| {
        append_session_in_tx(tx, &session, date_key, focus_minutes)
    })?;
    Ok(changed)
}

fn append_session_in_tx(
    tx: &mut Transaction<'_>,
    session: &JsonValue,
    date_key: &str,
    focus_minutes: i64,
) -> Result<(), String> {
    let history_id = ensure_root_list(tx, "history")?;
    let mut day_obj: Option<ObjId> = None;
    for i in 0..tx.length(&history_id) {
        if let Ok(Some((AmValue::Object(ObjType::Map), d_id))) = tx.get(&history_id, i) {
            if read_plain_str(tx, &d_id, "date").as_deref() == Some(date_key) {
                day_obj = Some(d_id);
                break;
            }
        }
    }

    let day_id = match day_obj {
        Some(id) => id,
        None => {
            let at = tx.length(&history_id);
            let new_day = json!({
                "date": date_key,
                "completedPomodoros": 0,
                "totalFocusMinutes": 0,
                "tasksCompleted": 0,
                "sessions": [],
            });
            insert_json_elem(tx, &history_id, at, &new_day, EntityKind::History, 0)?;
            match tx.get(&history_id, at) {
                Ok(Some((AmValue::Object(ObjType::Map), id))) => id,
                _ => return Err(err("WRITE_ERROR", "Failed to read inserted history day")),
            }
        }
    };

    let sessions_id = ensure_child_list(tx, &day_id, "sessions")?;
    let at = tx.length(&sessions_id);
    insert_json_elem(tx, &sessions_id, at, session, EntityKind::Session, 0)?;

    let is_focus = session
        .as_object()
        .and_then(|m| m.get("type"))
        .and_then(|v| v.as_str())
        == Some("focus");
    if is_focus {
        let cur_pomos = read_i64(tx, &day_id, "completedPomodoros").unwrap_or(0);
        let cur_mins = read_i64(tx, &day_id, "totalFocusMinutes").unwrap_or(0);
        tx.put(&day_id, "completedPomodoros", cur_pomos.saturating_add(1))
            .map_err(|e| err("WRITE_ERROR", e))?;
        tx.put(
            &day_id,
            "totalFocusMinutes",
            cur_mins.saturating_add(focus_minutes.max(0)),
        )
        .map_err(|e| err("WRITE_ERROR", e))?;
    }
    Ok(())
}

fn strip_null_optionals(val: &JsonValue, keys: &[&str]) -> JsonValue {
    match val {
        JsonValue::Object(map) => {
            let mut out = JsonMap::new();
            for (k, v) in map {
                if v.is_null() && keys.contains(&k.as_str()) {
                    continue;
                }
                out.insert(k.clone(), v.clone());
            }
            JsonValue::Object(out)
        }
        other => other.clone(),
    }
}
