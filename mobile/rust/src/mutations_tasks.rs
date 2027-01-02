//! Rule-11 in-place Automerge mutation implementations for Tasks and Pomodoro History.

use std::collections::{HashMap, HashSet, VecDeque};

use automerge::transaction::{Transactable, Transaction};
use automerge::{Automerge, ObjId, ObjType, ReadDoc, Value as AmValue};
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::doc_codec::{
    assert_id_is_free, canonical_json_number_from_f64, canonicalize_id, ensure_child_list,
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

    // 5. reorder: { movingId, targetId } matching Desktop reorderTodoItems
    if let Some(JsonValue::Object(reorder)) = ops.get("reorder") {
        let moving_id = reorder.get("movingId").and_then(|v| v.as_str()).unwrap_or("");
        let target_id = reorder.get("targetId").and_then(|v| v.as_str()).unwrap_or("");
        if !moving_id.is_empty() && !target_id.is_empty() && moving_id != target_id {
            if let Some((moving_idx, moving_obj, resolved_moving)) =
                resolve_entity_in_list(tx, &todos_id, moving_id, "Todo")?
            {
                if let Some((_, _, resolved_target)) =
                    resolve_entity_in_list(tx, &todos_id, target_id, "Todo")?
                {
                    if resolved_moving != resolved_target {
                        let moving_snapshot = read_map_to_json(tx, &moving_obj)?;
                        tx.delete(&todos_id, moving_idx)
                            .map_err(|e| err("WRITE_ERROR", e))?;
                        // Re-resolve target index AFTER deletion to avoid off-by-one when moving downward!
                        if let Some((new_target_idx, _, _)) =
                            resolve_entity_in_list(tx, &todos_id, &resolved_target, "Todo")?
                        {
                            insert_json_elem(
                                tx,
                                &todos_id,
                                new_target_idx,
                                &moving_snapshot,
                                EntityKind::Todo,
                                0,
                            )?;
                        } else {
                            let at = tx.length(&todos_id);
                            insert_json_elem(
                                tx,
                                &todos_id,
                                at,
                                &moving_snapshot,
                                EntityKind::Todo,
                                0,
                            )?;
                        }
                    }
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

const MAX_MYERS_EDIT_DISTANCE: usize = 256;
const MAX_MULTI_GAP_PRODUCT: usize = 4096;
const MAX_BUCKET_SCAN: usize = 64;

const VALID_TASK_BUCKETS: &[&str] = &["today", "this_week", "backlog"];
const VALID_TASK_CATEGORIES: &[&str] = &["do", "decide", "delegate", "delete"];

fn non_blank_id(obj: &JsonMap<String, JsonValue>) -> Option<&str> {
    obj.get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
}

fn non_empty_str<'a>(obj: &'a JsonMap<String, JsonValue>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
}

fn primary_text_field(obj: &JsonMap<String, JsonValue>) -> Option<&str> {
    non_empty_str(obj, "title").or_else(|| non_empty_str(obj, "text"))
}

fn created_at_conflicts(
    a: &JsonMap<String, JsonValue>,
    b: &JsonMap<String, JsonValue>,
) -> bool {
    match (non_empty_str(a, "createdAt"), non_empty_str(b, "createdAt")) {
        (Some(ca), Some(cb)) => ca != cb,
        _ => false,
    }
}

fn write_canonical_value(out: &mut String, val: &JsonValue, strip_nulls_and_blank_id: bool) {
    match val {
        JsonValue::Null => out.push_str("null"),
        JsonValue::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = n.as_f64() {
                if let Some(cn) = canonical_json_number_from_f64(f) {
                    out.push_str(&cn.to_string());
                } else {
                    out.push_str("null");
                }
            } else {
                out.push_str("null");
            }
        }
        JsonValue::String(s) => {
            if let Ok(encoded) = serde_json::to_string(s) {
                out.push_str(&encoded);
            } else {
                out.push_str("\"\"");
            }
        }
        JsonValue::Array(arr) => {
            out.push('[');
            for (i, item) in arr.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical_value(out, item, strip_nulls_and_blank_id);
            }
            out.push(']');
        }
        JsonValue::Object(map) => {
            out.push('{');
            let mut first = true;
            for (k, v) in map {
                if strip_nulls_and_blank_id {
                    if is_unsafe_key(k) || v.is_null() {
                        continue;
                    }
                    if k == "id"
                        && v.as_str().map(|s| s.trim().is_empty()).unwrap_or(false)
                    {
                        continue;
                    }
                }
                if !first {
                    out.push(',');
                }
                first = false;
                if let Ok(ek) = serde_json::to_string(k) {
                    out.push_str(&ek);
                }
                out.push(':');
                write_canonical_value(out, v, strip_nulls_and_blank_id);
            }
            out.push('}');
        }
    }
}

fn canonical_json_key(obj: &JsonMap<String, JsonValue>) -> String {
    let mut out = String::new();
    write_canonical_value(&mut out, &JsonValue::Object(obj.clone()), false);
    out
}

fn normalize_finite_int(v: Option<&JsonValue>, fallback: i64, min: i64, max: i64) -> i64 {
    match v.and_then(|x| x.as_f64()) {
        Some(f) if f.is_finite() => {
            let clamped = f.clamp(min as f64, max as f64);
            clamped as i64
        }
        _ => fallback,
    }
}

/// Canonicalizes an unkeyed entity equivalently to Dart `normalizeTask` (for
/// `EntityKind::Task`) while stripping `null` values, blank `"id"`, and
/// unsafe keys, and canonicalizing integral floats (`1.0 -> 1`). Preserves
/// empty strings on substantive keys like `title`/`text`.
fn normalized_json_key(obj: &JsonMap<String, JsonValue>, kind: EntityKind) -> String {
    let mut norm = JsonMap::new();
    for (k, v) in obj {
        if is_unsafe_key(k) || v.is_null() {
            continue;
        }
        if k == "id" && v.as_str().map(|s| s.trim().is_empty()).unwrap_or(false) {
            continue;
        }
        norm.insert(k.clone(), v.clone());
    }
    if kind == EntityKind::Task {
        let title_ok = norm.get("title").map(|v| v.is_string()).unwrap_or(false);
        if !title_ok {
            norm.insert("title".to_owned(), JsonValue::String(String::new()));
        }
        let est = normalize_finite_int(norm.get("estimatedPomodoros"), 0, i32::MIN as i64, i32::MAX as i64);
        norm.insert("estimatedPomodoros".to_owned(), json!(est));
        let done = normalize_finite_int(norm.get("completedPomodoros"), 0, i32::MIN as i64, i32::MAX as i64);
        norm.insert("completedPomodoros".to_owned(), json!(done));
        let is_done = norm.get("isCompleted").and_then(|v| v.as_bool()).unwrap_or(false);
        norm.insert("isCompleted".to_owned(), JsonValue::Bool(is_done));

        let bucket_ok = norm
            .get("bucket")
            .and_then(|v| v.as_str())
            .map(|s| VALID_TASK_BUCKETS.contains(&s))
            .unwrap_or(false);
        if !bucket_ok {
            norm.insert("bucket".to_owned(), json!("backlog"));
        }
        match norm.get("dueDate").and_then(|v| v.as_str()) {
            Some(s) if !s.trim().is_empty() => {
                let trimmed = s.trim().to_owned();
                norm.insert("dueDate".to_owned(), JsonValue::String(trimmed));
            }
            _ => {
                norm.remove("dueDate");
            }
        }
        if norm.contains_key("weeklyPomodoroPlan") {
            let wp = normalize_finite_int(norm.get("weeklyPomodoroPlan"), -1, 0, 99);
            if wp < 0 {
                norm.remove("weeklyPomodoroPlan");
            } else {
                norm.insert("weeklyPomodoroPlan".to_owned(), json!(wp));
            }
        }
        let cat_ok = norm
            .get("category")
            .and_then(|v| v.as_str())
            .map(|s| VALID_TASK_CATEGORIES.contains(&s))
            .unwrap_or(false);
        if !cat_ok {
            norm.remove("category");
        }
        if !norm.get("todos").map(|v| v.is_array()).unwrap_or(false) {
            norm.remove("todos");
        }
        if !norm.get("comments").map(|v| v.is_array()).unwrap_or(false) {
            norm.remove("comments");
        }
    }
    let mut out = String::new();
    write_canonical_value(&mut out, &JsonValue::Object(norm), true);
    out
}

fn json_scalars_equal(a: &JsonValue, b: &JsonValue) -> bool {
    match (a, b) {
        (JsonValue::Number(na), JsonValue::Number(nb)) => match (na.as_f64(), nb.as_f64()) {
            (Some(fa), Some(fb)) => fa == fb,
            _ => na == nb,
        },
        _ => a == b,
    }
}

fn unkeyed_pair_score(
    a: &JsonMap<String, JsonValue>,
    b: &JsonMap<String, JsonValue>,
    allow_weak_only: bool,
    for_delete: bool,
) -> Option<u32> {
    if created_at_conflicts(a, b) {
        return None;
    }
    let mut strong = 0u32;
    let same_created = match (non_empty_str(a, "createdAt"), non_empty_str(b, "createdAt")) {
        (Some(ca), Some(cb)) if ca == cb => {
            strong += 200;
            true
        }
        _ => false,
    };
    let text_a = primary_text_field(a);
    let text_b = primary_text_field(b);
    let conflicting_text = match (text_a, text_b) {
        (Some(ta), Some(tb)) => {
            if ta == tb {
                strong += 100;
                false
            } else {
                true
            }
        }
        _ => false,
    };
    let missing_one_sided_text = text_a.is_some() != text_b.is_some();
    if let (Some(da), Some(db)) = (non_empty_str(a, "description"), non_empty_str(b, "description"))
    {
        // Guard both Patch and Delete against template-description collisions when titles conflict,
        // and reject Delete when one side omits title/text and the other carries a non-empty one.
        if da == db
            && (!conflicting_text || same_created)
            && (!for_delete || !missing_one_sided_text || same_created)
        {
            strong += 40;
        }
    }
    if strong == 0 && !allow_weak_only {
        return None;
    }

    let mut weak = 0u32;
    if let (Some(ka), Some(kb)) = (non_empty_str(a, "keyResultId"), non_empty_str(b, "keyResultId"))
    {
        if ka == kb {
            weak += 20;
        }
    }
    for key in ["dueDate", "category"] {
        if let (Some(va), Some(vb)) = (non_empty_str(a, key), non_empty_str(b, key)) {
            if va == vb {
                weak += 10;
            }
        }
    }
    for (k, va) in a {
        if matches!(
            k.as_str(),
            "id" | "createdAt" | "title" | "text" | "description" | "keyResultId" | "dueDate" | "category"
        ) || va.is_null()
            || va.is_object()
            || va.is_array()
        {
            continue;
        }
        if let Some(vb) = b.get(k) {
            if !vb.is_null() && json_scalars_equal(va, vb) {
                weak += 5;
            }
        }
    }
    Some(strong + weak)
}

enum UnkeyedOp<'a> {
    Patch {
        prev_idx: usize,
        prev: &'a JsonMap<String, JsonValue>,
        next: &'a JsonMap<String, JsonValue>,
    },
    Delete {
        prev_idx: usize,
    },
    Insert {
        next: &'a JsonMap<String, JsonValue>,
        before_prev_anchor: Option<usize>,
    },
}

/// Computes the Longest Increasing Subsequence over `(a_idx, b_idx)` pairs in O(K log K).
fn lis_anchor_pairs(mut pairs: Vec<(usize, usize)>) -> Vec<(usize, usize)> {
    if pairs.len() <= 1 {
        return pairs;
    }
    pairs.sort_by_key(|&(ai, _)| ai);
    let mut tails: Vec<usize> = Vec::new(); // indices into `pairs`
    let mut parent: Vec<Option<usize>> = vec![None; pairs.len()];

    for i in 0..pairs.len() {
        let b_val = pairs[i].1;
        let pos = tails.partition_point(|&ti| pairs[ti].1 < b_val);
        if pos > 0 {
            parent[i] = Some(tails[pos - 1]);
        }
        if pos == tails.len() {
            tails.push(i);
        } else {
            tails[pos] = i;
        }
    }

    let mut out = Vec::with_capacity(tails.len());
    let mut cur = tails.last().copied();
    while let Some(i) = cur {
        out.push(pairs[i]);
        cur = parent[i];
    }
    out.reverse();
    out
}

/// Unique-only Patience LIS anchors inside `[ps..pe) x [ns..ne)` (immune to duplicate stealing).
fn patience_unique_anchors(
    prev_keys: &[String],
    next_keys: &[String],
    ps: usize,
    pe: usize,
    ns: usize,
    ne: usize,
) -> Vec<(usize, usize)> {
    let mut prev_pos: HashMap<&str, Option<usize>> = HashMap::new();
    for (i, key) in prev_keys[ps..pe].iter().enumerate() {
        prev_pos
            .entry(key.as_str())
            .and_modify(|slot| *slot = None)
            .or_insert(Some(ps + i));
    }
    let mut next_pos: HashMap<&str, Option<usize>> = HashMap::new();
    for (j, key) in next_keys[ns..ne].iter().enumerate() {
        next_pos
            .entry(key.as_str())
            .and_modify(|slot| *slot = None)
            .or_insert(Some(ns + j));
    }

    let mut unique_pairs: Vec<(usize, usize)> = Vec::new();
    for (k, p_opt) in prev_pos {
        if let Some(pi) = p_opt {
            if let Some(Some(nj)) = next_pos.get(k) {
                unique_pairs.push((pi, *nj));
            }
        }
    }
    lis_anchor_pairs(unique_pairs)
}

/// Bounded Myers O(ND) exact LCS anchor finder inside `[ps..pe) x [ns..ne)`.
/// Returns `None` if edit distance exceeds `max_d` (bounded memory: <= ~500 KB at `max_d = 256`).
fn bounded_myers_anchors(
    prev_keys: &[String],
    next_keys: &[String],
    ps: usize,
    pe: usize,
    ns: usize,
    ne: usize,
    max_d: usize,
) -> Option<Vec<(usize, usize)>> {
    let n = pe - ps;
    let m = ne - ns;
    if n == 0 || m == 0 {
        return Some(Vec::new());
    }
    if n.abs_diff(m) > max_d {
        return None;
    }
    let limit = max_d.min(n + m);
    let offset = limit as isize;
    let mut v = vec![0usize; 2 * limit + 1];
    let mut trace: Vec<Vec<usize>> = Vec::new();

    for d in 0..=limit {
        let di = d as isize;
        let mut x: usize;
        let mut reached = false;
        let mut next_v_snapshot = Vec::with_capacity(d + 1);
        for k in (-di..=di).step_by(2) {
            let idx = (k + offset) as usize;
            x = if k == -di || (k != di && v[idx - 1] < v[idx + 1]) {
                v[idx + 1]
            } else {
                v[idx - 1] + 1
            };
            let mut y = ((x as isize) - k) as usize;
            while x < n && y < m && prev_keys[ps + x] == next_keys[ns + y] {
                x += 1;
                y += 1;
            }
            v[idx] = x;
            next_v_snapshot.push(x);
            if x >= n && y >= m {
                reached = true;
            }
        }
        trace.push(next_v_snapshot);
        if reached {
            // Backtrack diagonal snake matches.
            let mut anchors: Vec<(usize, usize)> = Vec::new();
            let mut cx = n as isize;
            let mut cy = m as isize;
            for step in (0..=d).rev() {
                let k = cx - cy;
                let si = step as isize;
                let snap = &trace[step];
                let get_prev = |diag: isize| -> usize {
                    if step == 0 {
                        0
                    } else {
                        let prev_snap = &trace[step - 1];
                        let prev_si = (step - 1) as isize;
                        let pos = ((diag + prev_si) / 2) as usize;
                        prev_snap[pos]
                    }
                };
                let prev_k = if step == 0 {
                    0
                } else if k == -si
                    || (k != si && get_prev(k - 1) < get_prev(k + 1))
                {
                    k + 1
                } else {
                    k - 1
                };
                let prev_x = if step == 0 { 0 } else { get_prev(prev_k) as isize };
                let prev_y = prev_x - prev_k;

                while cx > prev_x && cy > prev_y {
                    cx -= 1;
                    cy -= 1;
                    anchors.push((ps + cx as usize, ns + cy as usize));
                }
                if step > 0 {
                    cx = prev_x;
                    cy = prev_y;
                }
                let _ = snap;
            }
            anchors.reverse();
            return Some(anchors);
        }
    }
    None
}

fn shared_prefix_len_chars(a: &str, b: &str) -> usize {
    a.chars()
        .zip(b.chars())
        .take_while(|(ca, cb)| ca == cb)
        .count()
}

/// Strong prefix continuity for equal-length batched local title edits:
/// requires >=6 chars, >=50% of the longer title, and >=2 complete shared
/// leading words (so `"Sprint 1"` vs `"Sprint 3"`, `"Phase 1: API"` vs
/// `"Phase 2: API"`, and `"Meeting A"` vs `"Meeting B"` never cross-match).
fn strong_prefix_continuity_score(ta: &str, tb: &str) -> Option<u32> {
    let pref = shared_prefix_len_chars(ta, tb);
    let longer = ta.chars().count().max(tb.chars().count());
    if pref < 6 || pref * 2 < longer {
        return None;
    }
    let prefix_str: String = ta.chars().take(pref).collect();
    let ends_at_boundary = |s: &str| {
        s.chars()
            .nth(pref)
            .map(|c| c.is_whitespace())
            .unwrap_or(true)
    };
    let mut words: Vec<&str> = prefix_str.split_whitespace().collect();
    let ends_on_space = prefix_str
        .chars()
        .last()
        .map(|c| c.is_whitespace())
        .unwrap_or(false);
    if !ends_on_space && !(ends_at_boundary(ta) && ends_at_boundary(tb)) && !words.is_empty() {
        // Drop the partial diverging word at the mismatch boundary.
        words.pop();
    }
    if words.len() >= 2 {
        Some(60 + pref.min(39) as u32)
    } else {
        None
    }
}

fn emit_subgap_ops<'a>(
    prev: &[&'a JsonMap<String, JsonValue>],
    next: &[&'a JsonMap<String, JsonValue>],
    ps: usize,
    pe: usize,
    ns: usize,
    ne: usize,
    before_prev_anchor: Option<usize>,
    ops: &mut Vec<UnkeyedOp<'a>>,
) {
    let p_len = pe - ps;
    let n_len = ne - ns;
    if p_len == 0 && n_len == 0 {
        return;
    }
    if p_len == 0 {
        for ni in ns..ne {
            ops.push(UnkeyedOp::Insert {
                next: next[ni],
                before_prev_anchor,
            });
        }
        return;
    }
    if n_len == 0 {
        for pi in ps..pe {
            ops.push(UnkeyedOp::Delete { prev_idx: pi });
        }
        return;
    }
    if p_len == 1 && n_len == 1 {
        if !created_at_conflicts(prev[ps], next[ns]) {
            ops.push(UnkeyedOp::Patch {
                prev_idx: ps,
                prev: prev[ps],
                next: next[ns],
            });
        } else {
            ops.push(UnkeyedOp::Delete { prev_idx: ps });
            ops.push(UnkeyedOp::Insert {
                next: next[ns],
                before_prev_anchor,
            });
        }
        return;
    }

    let mut matched_p = vec![false; p_len];
    let mut matched_n = vec![false; n_len];
    let mut pairs: Vec<(usize, usize)> = Vec::new();

    if p_len.saturating_mul(n_len) <= MAX_MULTI_GAP_PRODUCT {
        // Multi-item gap: REQUIRE strong identity match (createdAt/title/text/desc);
        // weak default scalars act ONLY as tie-breakers. When gap lengths match
        // (batched local edits), a >=50% shared title/text prefix (>=6 chars) also
        // qualifies as strong local continuity (never used for live-doc matching).
        let allow_title_prefix = p_len == n_len;
        let mut candidates: Vec<(u32, usize, usize, usize)> = Vec::new();
        for pi in 0..p_len {
            for ni in 0..n_len {
                let mut score_opt =
                    unkeyed_pair_score(prev[ps + pi], next[ns + ni], false, false);
                if score_opt.is_none()
                    && allow_title_prefix
                    && !created_at_conflicts(prev[ps + pi], next[ns + ni])
                {
                    if let (Some(ta), Some(tb)) = (
                        primary_text_field(prev[ps + pi]),
                        primary_text_field(next[ns + ni]),
                    ) {
                        score_opt = strong_prefix_continuity_score(ta, tb);
                    }
                }
                if let Some(score) = score_opt {
                    let dist = pi.abs_diff(ni);
                    candidates.push((score, dist, pi, ni));
                }
            }
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)).then_with(|| a.3.cmp(&b.3)));
        for (_, _, pi, ni) in candidates {
            if !matched_p[pi] && !matched_n[ni] {
                matched_p[pi] = true;
                matched_n[ni] = true;
                pairs.push((pi, ni));
            }
        }
    } else {
        // Large gap O(N) hash fallback:
        // Pass 1: composite `(createdAt, primary_text)` so batch-imported tasks sharing
        // a timestamp never cross-pair or swap ObjIds on reorder.
        let mut next_by_created_text: HashMap<(&str, &str), VecDeque<usize>> = HashMap::new();
        for ni in 0..n_len {
            if let (Some(ca), Some(t)) = (
                non_empty_str(next[ns + ni], "createdAt"),
                primary_text_field(next[ns + ni]),
            ) {
                next_by_created_text
                    .entry((ca, t))
                    .or_default()
                    .push_back(ni);
            }
        }
        for pi in 0..p_len {
            if let (Some(ca), Some(t)) = (
                non_empty_str(prev[ps + pi], "createdAt"),
                primary_text_field(prev[ps + pi]),
            ) {
                if let Some(bucket) = next_by_created_text.get_mut(&(ca, t)) {
                    while let Some(ni) = bucket.pop_front() {
                        if !matched_n[ni] {
                            matched_p[pi] = true;
                            matched_n[ni] = true;
                            pairs.push((pi, ni));
                            break;
                        }
                    }
                }
            }
        }

        // Pass 2: remaining UNIQUE `createdAt` matches (only when a timestamp occurs
        // once in each remaining slice, so batch-imported tasks sharing a timestamp
        // never cross-pair unrelated items).
        let mut next_by_created: HashMap<&str, Option<usize>> = HashMap::new();
        for ni in 0..n_len {
            if matched_n[ni] {
                continue;
            }
            if let Some(ca) = non_empty_str(next[ns + ni], "createdAt") {
                next_by_created
                    .entry(ca)
                    .and_modify(|slot| *slot = None)
                    .or_insert(Some(ni));
            }
        }
        let mut prev_created_counts: HashMap<&str, usize> = HashMap::new();
        for pi in 0..p_len {
            if matched_p[pi] {
                continue;
            }
            if let Some(ca) = non_empty_str(prev[ps + pi], "createdAt") {
                *prev_created_counts.entry(ca).or_insert(0) += 1;
            }
        }
        for pi in 0..p_len {
            if matched_p[pi] {
                continue;
            }
            if let Some(ca) = non_empty_str(prev[ps + pi], "createdAt") {
                if prev_created_counts.get(ca) == Some(&1) {
                    if let Some(Some(ni)) = next_by_created.get(ca) {
                        if !matched_n[*ni] {
                            matched_p[pi] = true;
                            matched_n[*ni] = true;
                            pairs.push((pi, *ni));
                        }
                    }
                }
            }
        }

        let mut next_by_text: HashMap<&str, VecDeque<usize>> = HashMap::new();
        for ni in 0..n_len {
            if matched_n[ni] {
                continue;
            }
            if let Some(t) = primary_text_field(next[ns + ni]) {
                next_by_text.entry(t).or_default().push_back(ni);
            }
        }
        for pi in 0..p_len {
            if matched_p[pi] {
                continue;
            }
            if let Some(t) = primary_text_field(prev[ps + pi]) {
                if let Some(bucket) = next_by_text.get_mut(t) {
                    let mut chosen: Option<usize> = None;
                    for _ in 0..bucket.len().min(MAX_BUCKET_SCAN) {
                        if let Some(ni) = bucket.pop_front() {
                            if !matched_n[ni] && !created_at_conflicts(prev[ps + pi], next[ns + ni])
                            {
                                chosen = Some(ni);
                                break;
                            }
                            if !matched_n[ni] {
                                bucket.push_back(ni);
                            }
                        }
                    }
                    if let Some(ni) = chosen {
                        matched_p[pi] = true;
                        matched_n[ni] = true;
                        pairs.push((pi, ni));
                    }
                }
            }
        }
    }

    pairs.sort_by_key(|&(pi, _)| pi);
    for (pi, ni) in pairs {
        ops.push(UnkeyedOp::Patch {
            prev_idx: ps + pi,
            prev: prev[ps + pi],
            next: next[ns + ni],
        });
    }
    for pi in 0..p_len {
        if !matched_p[pi] {
            ops.push(UnkeyedOp::Delete { prev_idx: ps + pi });
        }
    }
    for ni in 0..n_len {
        if !matched_n[ni] {
            ops.push(UnkeyedOp::Insert {
                next: next[ns + ni],
                before_prev_anchor,
            });
        }
    }
}

/// Plans minimal in-place operations for unkeyed (missing or blank `id`) items
/// using O(N) memory: prefix/suffix trim -> True Patience unique-only LIS ->
/// per-gap prefix/suffix trim + Bounded Myers O(ND) -> strong-identity gap matching.
fn plan_unkeyed_ops<'a>(
    prev: &[&'a JsonMap<String, JsonValue>],
    next: &[&'a JsonMap<String, JsonValue>],
) -> Vec<UnkeyedOp<'a>> {
    if prev.is_empty() && next.is_empty() {
        return Vec::new();
    }
    if prev.is_empty() {
        return next
            .iter()
            .map(|&n| UnkeyedOp::Insert {
                next: n,
                before_prev_anchor: None,
            })
            .collect();
    }
    if next.is_empty() {
        return (0..prev.len())
            .map(|pi| UnkeyedOp::Delete { prev_idx: pi })
            .collect();
    }

    let prev_keys: Vec<String> = prev.iter().map(|m| canonical_json_key(m)).collect();
    let next_keys: Vec<String> = next.iter().map(|m| canonical_json_key(m)).collect();

    // 1. O(1)-space exact prefix & suffix trim.
    let mut prefix = 0usize;
    let min_len = prev_keys.len().min(next_keys.len());
    while prefix < min_len && prev_keys[prefix] == next_keys[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < (min_len - prefix)
        && prev_keys[prev_keys.len() - 1 - suffix] == next_keys[next_keys.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let p_mid_end = prev_keys.len() - suffix;
    let n_mid_end = next_keys.len() - suffix;
    if prefix == p_mid_end && prefix == n_mid_end {
        return Vec::new();
    }

    let mut ops = Vec::new();
    let trailing_anchor = if suffix > 0 { Some(p_mid_end) } else { None };

    // 2. True Patience unique-only LIS anchors inside middle window.
    let mut unique_anchors =
        patience_unique_anchors(&prev_keys, &next_keys, prefix, p_mid_end, prefix, n_mid_end);
    unique_anchors.push((p_mid_end, n_mid_end));

    // 3. Process each gap between unique anchors: re-trim prefix/suffix + bounded Myers O(ND).
    let (mut p_cursor, mut n_cursor) = (prefix, prefix);
    for (p_end, n_end) in unique_anchors {
        let gap_anchor = if p_end < p_mid_end {
            Some(p_end)
        } else {
            trailing_anchor
        };

        // Re-trim exact prefix/suffix inside gap (handles shifted duplicates immediately).
        let mut gp = 0usize;
        let g_min = (p_end - p_cursor).min(n_end - n_cursor);
        while gp < g_min && prev_keys[p_cursor + gp] == next_keys[n_cursor + gp] {
            gp += 1;
        }
        let mut gs = 0usize;
        while gs < (g_min - gp)
            && prev_keys[p_end - 1 - gs] == next_keys[n_end - 1 - gs]
        {
            gs += 1;
        }
        let inner_ps = p_cursor + gp;
        let inner_pe = p_end - gs;
        let inner_ns = n_cursor + gp;
        let inner_ne = n_end - gs;
        let inner_anchor = if gs > 0 { Some(inner_pe) } else { gap_anchor };

        if inner_ps < inner_pe || inner_ns < inner_ne {
            if let Some(mut myers_anchors) = bounded_myers_anchors(
                &prev_keys,
                &next_keys,
                inner_ps,
                inner_pe,
                inner_ns,
                inner_ne,
                MAX_MYERS_EDIT_DISTANCE,
            ) {
                myers_anchors.push((inner_pe, inner_ne));
                let (mut sub_p, mut sub_n) = (inner_ps, inner_ns);
                for (mp, mn) in myers_anchors {
                    let sub_anchor = if mp < inner_pe { Some(mp) } else { inner_anchor };
                    emit_subgap_ops(prev, next, sub_p, mp, sub_n, mn, sub_anchor, &mut ops);
                    sub_p = mp + 1;
                    sub_n = mn + 1;
                }
            } else {
                emit_subgap_ops(
                    prev,
                    next,
                    inner_ps,
                    inner_pe,
                    inner_ns,
                    inner_ne,
                    inner_anchor,
                    &mut ops,
                );
            }
        }

        p_cursor = p_end + 1;
        n_cursor = n_end + 1;
    }

    ops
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

fn insert_clean_task_at(
    tx: &mut Transaction<'_>,
    tasks_id: &ObjId,
    at: usize,
    obj: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    let clean = strip_null_optionals(&JsonValue::Object(obj.clone()), OPTIONAL_TASK_KEYS);
    insert_json_elem(tx, tasks_id, at, &clean, EntityKind::Task, 0)
}

/// Safe O(N) live-doc matching for unkeyed items with ZERO blind positional fallback:
/// - Tier 1a: O(N) exact canonical hash across ALL `prev_unkeyed` (surviving anchors claim first).
/// - Tier 1b: O(N) normalized canonical hash across ALL remaining `prev_unkeyed` (handles
///   legacy tasks omitting `"bucket"` or `TaskDetailsSheet` `null` optionals).
/// - Tier 3 (active ops only): O(N)-indexed identity match by `createdAt`, `title`/`text`,
///   and `description` (with safe-delete & surviving-anchor-theft guards).
fn match_unkeyed_doc_objs(
    tx: &Transaction<'_>,
    list_id: &ObjId,
    prev_unkeyed: &[&JsonMap<String, JsonValue>],
    unkeyed_ops: &[UnkeyedOp<'_>],
    kind: EntityKind,
) -> Result<Vec<Option<ObjId>>, String> {
    if prev_unkeyed.is_empty() {
        return Ok(Vec::new());
    }

    // Single linear `list_range` read pass.
    let mut doc_unkeyed: Vec<(ObjId, JsonMap<String, JsonValue>)> = Vec::new();
    for item in tx.list_range(list_id, ..) {
        let item_id = item.id();
        if matches!(item.value.into_value(), AmValue::Object(ObjType::Map))
            && read_plain_id(tx, &item_id).trim().is_empty()
        {
            if let JsonValue::Object(map) = read_map_to_json(tx, &item_id)? {
                doc_unkeyed.push((item_id, map));
            }
        }
    }

    let mut claimed = vec![false; doc_unkeyed.len()];
    let mut matched: Vec<Option<ObjId>> = vec![None; prev_unkeyed.len()];

    // Classify active ops BEFORE Tier 1a so surviving anchors always claim first,
    // followed by active Patch ops, and finally active Delete ops.
    let mut op_rank = vec![0u8; prev_unkeyed.len()]; // 0 = anchor, 1 = Patch, 2 = Delete
    for op in unkeyed_ops {
        match op {
            UnkeyedOp::Patch { prev_idx, .. } => op_rank[*prev_idx] = 1,
            UnkeyedOp::Delete { prev_idx } => op_rank[*prev_idx] = 2,
            UnkeyedOp::Insert { .. } => {}
        }
    }

    let claim_nearest_in_bucket = |bucket: &mut std::collections::BTreeSet<usize>,
                                   target_pi: usize,
                                   claimed: &mut [bool]|
     -> Option<usize> {
        let prev_cand = bucket.range(..=target_pi).next_back().copied();
        let next_cand = bucket.range(target_pi..).next().copied();
        let chosen = match (prev_cand, next_cand) {
            (Some(lo), Some(hi)) => {
                if hi.abs_diff(target_pi) < lo.abs_diff(target_pi) {
                    Some(hi)
                } else {
                    Some(lo)
                }
            }
            (Some(lo), None) => Some(lo),
            (None, Some(hi)) => Some(hi),
            (None, None) => None,
        }?;
        bucket.remove(&chosen);
        claimed[chosen] = true;
        Some(chosen)
    };

    // Tier 1a: O(N log N) exact canonical JSON hash, surviving anchors first -> Patch -> Delete,
    // preferring exact/nearest live index so duplicate deletes remove the intended slot.
    let mut doc_exact: HashMap<String, std::collections::BTreeSet<usize>> = HashMap::new();
    for (di, (_, dm)) in doc_unkeyed.iter().enumerate() {
        doc_exact
            .entry(canonical_json_key(dm))
            .or_default()
            .insert(di);
    }
    let prev_exact_keys: Vec<String> = prev_unkeyed.iter().map(|p| canonical_json_key(p)).collect();
    for rank in 0u8..=2 {
        for (pi, key) in prev_exact_keys.iter().enumerate() {
            if op_rank[pi] != rank || matched[pi].is_some() {
                continue;
            }
            if let Some(bucket) = doc_exact.get_mut(key) {
                if let Some(di) = claim_nearest_in_bucket(bucket, pi, &mut claimed) {
                    matched[pi] = Some(doc_unkeyed[di].0.clone());
                }
            }
        }
    }

    // Tier 1b: O(N log N) normalized canonical JSON hash, surviving anchors first -> Patch -> Delete.
    if matched.iter().any(|m| m.is_none()) {
        let mut doc_norm: HashMap<String, std::collections::BTreeSet<usize>> = HashMap::new();
        for (di, (_, dm)) in doc_unkeyed.iter().enumerate() {
            if !claimed[di] {
                doc_norm
                    .entry(normalized_json_key(dm, kind))
                    .or_default()
                    .insert(di);
            }
        }
        let prev_norm_keys: Vec<Option<String>> = prev_unkeyed
            .iter()
            .enumerate()
            .map(|(pi, p)| matched[pi].is_none().then(|| normalized_json_key(p, kind)))
            .collect();
        for rank in 0u8..=2 {
            for (pi, key_opt) in prev_norm_keys.iter().enumerate() {
                if op_rank[pi] != rank || matched[pi].is_some() {
                    continue;
                }
                if let Some(key) = key_opt {
                    if let Some(bucket) = doc_norm.get_mut(key) {
                        if let Some(di) = claim_nearest_in_bucket(bucket, pi, &mut claimed) {
                            matched[pi] = Some(doc_unkeyed[di].0.clone());
                        }
                    }
                }
            }
        }
    }

    // Collect active Patch/Delete prev indices needing Tier 3 resolution.
    let mut active_ops: Vec<(usize, bool)> = Vec::new(); // (prev_idx, is_delete)
    for op in unkeyed_ops {
        match op {
            UnkeyedOp::Patch { prev_idx, .. } if matched[*prev_idx].is_none() => {
                active_ops.push((*prev_idx, false));
            }
            UnkeyedOp::Delete { prev_idx } if matched[*prev_idx].is_none() => {
                active_ops.push((*prev_idx, true));
            }
            _ => {}
        }
    }
    if active_ops.is_empty() {
        return Ok(matched);
    }

    // Tier 3: O(N)-indexed global best-score-first identity matching with composite
    // exact anchor keys and non-truncating surviving-anchor-theft & safe-delete guards.
    const MAX_ANCHOR_LINEAR_SCAN: usize = 512;
    let mut doc_by_created: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut doc_by_text: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut doc_by_desc: HashMap<&str, Vec<usize>> = HashMap::new();
    for (di, (_, dm)) in doc_unkeyed.iter().enumerate() {
        if claimed[di] {
            continue;
        }
        if let Some(ca) = non_empty_str(dm, "createdAt") {
            doc_by_created.entry(ca).or_default().push(di);
        }
        if let Some(t) = primary_text_field(dm) {
            doc_by_text.entry(t).or_default().push(di);
        }
        if let Some(d) = non_empty_str(dm, "description") {
            doc_by_desc.entry(d).or_default().push(di);
        }
    }

    let mut anchor_by_created: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut anchor_by_text: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut anchor_by_desc: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut anchor_by_created_text: HashMap<(&str, &str), Vec<usize>> = HashMap::new();
    let mut anchor_by_text_desc: HashMap<(&str, &str), Vec<usize>> = HashMap::new();
    for (ai, prev_obj) in prev_unkeyed.iter().enumerate() {
        if op_rank[ai] != 0 || matched[ai].is_some() {
            continue;
        }
        let ca_opt = non_empty_str(prev_obj, "createdAt");
        let t_opt = primary_text_field(prev_obj);
        let d_opt = non_empty_str(prev_obj, "description");
        if let Some(ca) = ca_opt {
            anchor_by_created.entry(ca).or_default().push(ai);
        }
        if let Some(t) = t_opt {
            anchor_by_text.entry(t).or_default().push(ai);
        }
        if let Some(d) = d_opt {
            anchor_by_desc.entry(d).or_default().push(ai);
        }
        if let (Some(ca), Some(t)) = (ca_opt, t_opt) {
            anchor_by_created_text.entry((ca, t)).or_default().push(ai);
        }
        if let (Some(t), Some(d)) = (t_opt, d_opt) {
            anchor_by_text_desc.entry((t, d)).or_default().push(ai);
        }
    }

    // Build global candidate list across ALL active_ops before claiming anything so
    // an earlier Delete can never steal a live doc object from a higher-scoring Patch
    // or starve later active ops in shared buckets.
    let mut global_candidates: Vec<(u32, u8, usize, usize, usize)> = Vec::new();
    for (pi, is_delete) in active_ops {
        let prev_obj = prev_unkeyed[pi];
        let mut seen_di: HashSet<usize> = HashSet::new();
        let is_patch_rank = if is_delete { 0u8 } else { 1u8 };

        let mut push_bucket = |bucket_opt: Option<&Vec<usize>>| {
            if let Some(bucket) = bucket_opt {
                for &di in bucket.iter().take(MAX_BUCKET_SCAN) {
                    if seen_di.insert(di) {
                        if let Some(score) =
                            unkeyed_pair_score(prev_obj, &doc_unkeyed[di].1, false, is_delete)
                        {
                            global_candidates.push((score, is_patch_rank, pi, di.abs_diff(pi), di));
                        }
                    }
                }
            }
        };

        if let Some(ca) = non_empty_str(prev_obj, "createdAt") {
            push_bucket(doc_by_created.get(ca));
        }
        if let Some(t) = primary_text_field(prev_obj) {
            push_bucket(doc_by_text.get(t));
        }
        if let Some(d) = non_empty_str(prev_obj, "description") {
            push_bucket(doc_by_desc.get(d));
        }
    }

    global_candidates.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
            .then_with(|| a.4.cmp(&b.4))
    });

    for (best_score, is_patch_rank, pi, _, di) in global_candidates {
        if matched[pi].is_some() || claimed[di] {
            continue;
        }
        let is_delete = is_patch_rank == 0;
        let dm = &doc_unkeyed[di].1;
        let dm_ca = non_empty_str(dm, "createdAt");
        let dm_t = primary_text_field(dm);
        let dm_d = non_empty_str(dm, "description");

        let mut stolen_from_anchor = false;
        let mut check_anchors = |bucket_opt: Option<&Vec<usize>>| {
            if stolen_from_anchor {
                return;
            }
            if let Some(bucket) = bucket_opt {
                if bucket.len() > MAX_ANCHOR_LINEAR_SCAN {
                    // Fail safe on massive identical-key anchor buckets for Delete
                    // while avoiding O(N^2) scans.
                    if is_delete {
                        stolen_from_anchor = true;
                        return;
                    }
                }
                for &ai in bucket.iter().take(MAX_ANCHOR_LINEAR_SCAN) {
                    if let Some(anchor_score) =
                        unkeyed_pair_score(prev_unkeyed[ai], dm, false, false)
                    {
                        if anchor_score >= best_score {
                            stolen_from_anchor = true;
                            break;
                        }
                    }
                }
            }
        };
        if let (Some(ca), Some(t)) = (dm_ca, dm_t) {
            check_anchors(anchor_by_created_text.get(&(ca, t)));
        }
        if let (Some(t), Some(d)) = (dm_t, dm_d) {
            check_anchors(anchor_by_text_desc.get(&(t, d)));
        }
        if let Some(ca) = dm_ca {
            check_anchors(anchor_by_created.get(ca));
        }
        if let Some(t) = dm_t {
            check_anchors(anchor_by_text.get(t));
        }
        if let Some(d) = dm_d {
            check_anchors(anchor_by_desc.get(d));
        }
        if stolen_from_anchor {
            continue;
        }
        claimed[di] = true;
        matched[pi] = Some(doc_unkeyed[di].0.clone());
    }

    Ok(matched)
}

/// Rule-11 UI diff applicator: diffs `next_tasks` against `prev_tasks` (never
/// against the live doc!) per field so concurrent writes from Desktop/sync on
/// unchanged fields or newly added tasks are preserved. Also detects explicit
/// reordering (e.g. Eisenhower priority sort) and preserves legacy/imported
/// tasks without a non-blank `id`.
pub fn apply_tasks_diff_in_place(
    doc: &mut Automerge,
    prev_tasks_json: &str,
    next_tasks_json: &str,
) -> Result<bool, String> {
    let prev_list: Vec<JsonValue> =
        serde_json::from_str(prev_tasks_json).map_err(|e| err("INVALID_INPUT", e))?;
    let next_list: Vec<JsonValue> =
        serde_json::from_str(next_tasks_json).map_err(|e| err("INVALID_INPUT", e))?;

    let mut prev_by_id: HashMap<String, &JsonMap<String, JsonValue>> = HashMap::new();
    let mut prev_order: Vec<String> = Vec::new();
    let mut prev_unkeyed: Vec<&JsonMap<String, JsonValue>> = Vec::new();
    for item in &prev_list {
        if let Some(obj) = item.as_object() {
            if let Some(id) = non_blank_id(obj) {
                prev_by_id.insert(id.to_owned(), obj);
                prev_order.push(id.to_owned());
            } else {
                prev_unkeyed.push(obj);
            }
        }
    }

    let mut next_by_id: HashMap<String, &JsonMap<String, JsonValue>> = HashMap::new();
    let mut next_order: Vec<String> = Vec::new();
    let mut next_unkeyed: Vec<&JsonMap<String, JsonValue>> = Vec::new();
    for item in &next_list {
        if let Some(obj) = item.as_object() {
            if let Some(id) = non_blank_id(obj) {
                next_by_id.insert(id.to_owned(), obj);
                next_order.push(id.to_owned());
            } else {
                next_unkeyed.push(obj);
            }
        }
    }

    let deleted_ids: Vec<String> = prev_order
        .iter()
        .filter(|id| !next_by_id.contains_key(*id))
        .cloned()
        .collect();
    let added: Vec<&JsonMap<String, JsonValue>> = next_list
        .iter()
        .filter_map(|v| v.as_object())
        .filter(|obj| {
            non_blank_id(obj)
                .map(|id| !prev_by_id.contains_key(id))
                .unwrap_or(false)
        })
        .collect();
    let changed_pairs: Vec<(String, &JsonMap<String, JsonValue>, &JsonMap<String, JsonValue>)> =
        next_list
            .iter()
            .filter_map(|v| v.as_object())
            .filter_map(|next_obj| {
                let id = non_blank_id(next_obj)?;
                let prev_obj = prev_by_id.get(id)?;
                if *prev_obj != next_obj {
                    Some((id.to_owned(), *prev_obj, next_obj))
                } else {
                    None
                }
            })
            .collect();

    // Check if the relative order of surviving tasks explicitly changed (e.g. Eisenhower sort).
    let surviving_prev: Vec<&String> = prev_order
        .iter()
        .filter(|id| next_by_id.contains_key(*id))
        .collect();
    let surviving_next: Vec<&String> = next_order
        .iter()
        .filter(|id| prev_by_id.contains_key(*id))
        .collect();
    let reordered = surviving_prev != surviving_next;

    let unkeyed_ops = plan_unkeyed_ops(&prev_unkeyed, &next_unkeyed);

    if deleted_ids.is_empty()
        && added.is_empty()
        && changed_pairs.is_empty()
        && !reordered
        && unkeyed_ops.is_empty()
    {
        return Ok(false);
    }

    let (_, changed) = run_tx(doc, "Update tasks in place", |tx| {
        let tasks_id = ensure_root_list(tx, "tasks")?;

        // Match existing unkeyed doc entries up front by ObjId so keyed mutations
        // cannot shift their slots.
        let unkeyed_doc_objs = if unkeyed_ops.is_empty() {
            Vec::new()
        } else {
            match_unkeyed_doc_objs(
                tx,
                &tasks_id,
                &prev_unkeyed,
                &unkeyed_ops,
                EntityKind::Task,
            )?
        };

        // 1. Delete removed keyed tasks
        for del_id in &deleted_ids {
            if let Some((idx, _, _)) = resolve_entity_in_list(tx, &tasks_id, del_id, "Task")? {
                tx.delete(&tasks_id, idx)
                    .map_err(|e| err("WRITE_ERROR", e))?;
            }
        }

        // 2. Patch changed keyed tasks field-by-field vs `prev_obj`
        for (id, prev_obj, next_obj) in &changed_pairs {
            if let Some((_, doc_obj, _)) = resolve_entity_in_list(tx, &tasks_id, id, "Task")? {
                diff_task_fields(tx, &doc_obj, prev_obj, next_obj)?;
            } else {
                append_clean_task(tx, &tasks_id, next_obj)?;
            }
        }

        // 3. Append newly added keyed tasks
        for add_obj in &added {
            if let Some(id) = non_blank_id(add_obj) {
                if resolve_entity_in_list(tx, &tasks_id, id, "Task")?.is_none() {
                    append_clean_task(tx, &tasks_id, add_obj)?;
                }
            }
        }

        // 4. Apply unkeyed (missing or blank `id`) task edits, deletions, and additions
        apply_unkeyed_ops_to_list(
            tx,
            &tasks_id,
            &prev_unkeyed,
            &unkeyed_ops,
            &unkeyed_doc_objs,
            EntityKind::Task,
            |tx, doc_obj, prev, next| diff_task_fields(tx, doc_obj, prev, next),
            insert_clean_task_at,
        )?;

        // 5. If user explicitly reordered keyed tasks (Eisenhower priority order), reorder surviving IDs
        //    while keeping any concurrent remotely-added tasks intact at the end.
        if reordered {
            reorder_list_by_ids(tx, &tasks_id, &next_order, EntityKind::Task)?;
        }

        Ok(())
    })?;

    Ok(changed)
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
        put_json_field(tx, doc_obj, key, next_val, EntityKind::Task, 0)?;
    }

    Ok(())
}

fn apply_unkeyed_ops_to_list<P, I>(
    tx: &mut Transaction<'_>,
    list_id: &ObjId,
    prev_unkeyed: &[&JsonMap<String, JsonValue>],
    unkeyed_ops: &[UnkeyedOp<'_>],
    unkeyed_doc_objs: &[Option<ObjId>],
    elem_kind: EntityKind,
    mut patch_fn: P,
    mut insert_fn: I,
) -> Result<(), String>
where
    P: FnMut(
        &mut Transaction<'_>,
        &ObjId,
        &JsonMap<String, JsonValue>,
        &JsonMap<String, JsonValue>,
    ) -> Result<(), String>,
    I: FnMut(
        &mut Transaction<'_>,
        &ObjId,
        usize,
        &JsonMap<String, JsonValue>,
    ) -> Result<(), String>,
{
    if unkeyed_ops.is_empty() {
        return Ok(());
    }
    let mut delete_objs: HashSet<ObjId> = HashSet::new();
    // Key move-copy snapshots by `prev_unkeyed[prev_idx]` (canonical & normalized),
    // NOT by the live doc map, so concurrent remote edits on the moved item survive.
    let mut moved_by_exact: HashMap<String, VecDeque<JsonMap<String, JsonValue>>> = HashMap::new();
    let mut moved_by_norm: HashMap<String, VecDeque<JsonMap<String, JsonValue>>> = HashMap::new();
    for op in unkeyed_ops {
        if let UnkeyedOp::Delete { prev_idx } = op {
            if let Some(Some(doc_obj)) = unkeyed_doc_objs.get(*prev_idx) {
                delete_objs.insert(doc_obj.clone());
                if let (Some(prev_obj), Ok(JsonValue::Object(live_map))) =
                    (prev_unkeyed.get(*prev_idx), read_map_to_json(tx, doc_obj))
                {
                    moved_by_exact
                        .entry(canonical_json_key(prev_obj))
                        .or_default()
                        .push_back(live_map.clone());
                    moved_by_norm
                        .entry(normalized_json_key(prev_obj, elem_kind))
                        .or_default()
                        .push_back(live_map);
                }
            }
        }
    }

    let mut cached_anchor: Option<(usize, usize)> = None; // (prev_anchor_idx, live_index)
    for op in unkeyed_ops {
        match op {
            UnkeyedOp::Patch {
                prev_idx,
                prev,
                next,
            } => {
                if let Some(Some(doc_obj)) = unkeyed_doc_objs.get(*prev_idx) {
                    patch_fn(tx, doc_obj, prev, next)?;
                } else {
                    let at = tx.length(list_id);
                    insert_fn(tx, list_id, at, next)?;
                }
            }
            UnkeyedOp::Delete { .. } => {}
            UnkeyedOp::Insert {
                next,
                before_prev_anchor,
            } => {
                let mut at = tx.length(list_id);
                if let Some(anchor_idx) = before_prev_anchor {
                    match cached_anchor {
                        Some((last_idx, last_at)) if last_idx == *anchor_idx => {
                            at = last_at;
                        }
                        _ => {
                            if let Some(Some(anchor_obj)) = unkeyed_doc_objs.get(*anchor_idx) {
                                for item in tx.list_range(list_id, ..) {
                                    if item.id() == *anchor_obj {
                                        at = item.index;
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
                let exact_key = canonical_json_key(next);
                let live_move_snap = moved_by_exact
                    .get_mut(&exact_key)
                    .and_then(|q| q.pop_front())
                    .or_else(|| {
                        let norm_key = normalized_json_key(next, elem_kind);
                        moved_by_norm.get_mut(&norm_key).and_then(|q| q.pop_front())
                    });
                if let Some(ref snap) = live_move_snap {
                    insert_fn(tx, list_id, at, snap)?;
                } else {
                    insert_fn(tx, list_id, at, next)?;
                }
                if let Some(anchor_idx) = before_prev_anchor {
                    // The inserted element sits directly before the anchor, shifting it by +1.
                    cached_anchor = Some((*anchor_idx, at + 1));
                } else if let Some((_, ref mut last_at)) = cached_anchor {
                    if at <= *last_at {
                        *last_at += 1;
                    }
                }
            }
        }
    }
    if !delete_objs.is_empty() {
        let mut del_indices: Vec<usize> = tx
            .list_range(list_id, ..)
            .filter(|item| delete_objs.contains(&item.id()))
            .map(|item| item.index)
            .collect();
        del_indices.sort_unstable();
        for idx in del_indices.into_iter().rev() {
            tx.delete(list_id, idx)
                .map_err(|e| err("WRITE_ERROR", e))?;
        }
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
    if prev_arr.is_empty() && next_arr.is_empty() {
        return Ok(());
    }

    let mut prev_by_id: HashMap<String, &JsonMap<String, JsonValue>> = HashMap::new();
    let mut prev_order: Vec<String> = Vec::new();
    let mut prev_unkeyed: Vec<&JsonMap<String, JsonValue>> = Vec::new();
    for v in prev_arr {
        if let Some(m) = v.as_object() {
            if let Some(id) = non_blank_id(m) {
                prev_by_id.insert(id.to_owned(), m);
                prev_order.push(id.to_owned());
            } else {
                prev_unkeyed.push(m);
            }
        }
    }
    let mut next_by_id: HashMap<String, &JsonMap<String, JsonValue>> = HashMap::new();
    let mut next_order: Vec<String> = Vec::new();
    let mut next_unkeyed: Vec<&JsonMap<String, JsonValue>> = Vec::new();
    for v in next_arr {
        if let Some(m) = v.as_object() {
            if let Some(id) = non_blank_id(m) {
                next_by_id.insert(id.to_owned(), m);
                next_order.push(id.to_owned());
            } else {
                next_unkeyed.push(m);
            }
        }
    }

    let has_deleted_keyed = prev_order.iter().any(|id| !next_by_id.contains_key(id));
    let has_added_keyed = next_arr.iter().filter_map(|v| v.as_object()).any(|m| {
        non_blank_id(m)
            .map(|id| !prev_by_id.contains_key(id))
            .unwrap_or(false)
    });
    let has_changed_keyed = next_arr.iter().filter_map(|v| v.as_object()).any(|m| {
        non_blank_id(m)
            .and_then(|id| prev_by_id.get(id))
            .map(|prev_m| {
                m.iter()
                    .any(|(k, v)| !is_unsafe_key(k) && prev_m.get(k) != Some(v))
                    || prev_m
                        .keys()
                        .any(|k| !is_unsafe_key(k) && !m.contains_key(k))
            })
            .unwrap_or(false)
    });
    let surviving_prev: Vec<&String> = prev_order
        .iter()
        .filter(|id| next_by_id.contains_key(*id))
        .collect();
    let surviving_next: Vec<&String> = next_order
        .iter()
        .filter(|id| prev_by_id.contains_key(*id))
        .collect();
    let reordered = surviving_prev != surviving_next;

    let unkeyed_ops = plan_unkeyed_ops(&prev_unkeyed, &next_unkeyed);
    let has_unkeyed_insert_or_patch = unkeyed_ops
        .iter()
        .any(|op| !matches!(op, UnkeyedOp::Delete { .. }));

    if !has_deleted_keyed
        && !has_added_keyed
        && !has_changed_keyed
        && !reordered
        && unkeyed_ops.is_empty()
    {
        return Ok(());
    }

    let existing_list_id = match tx.get(parent_obj, list_key) {
        Ok(Some((AmValue::Object(ObjType::List), id))) => Some(id),
        _ => None,
    };
    let list_id = match existing_list_id {
        Some(id) => id,
        None if has_added_keyed || has_changed_keyed || has_unkeyed_insert_or_patch => {
            ensure_child_list(tx, parent_obj, list_key)?
        }
        None => return Ok(()),
    };

    let unkeyed_doc_objs = if unkeyed_ops.is_empty() {
        Vec::new()
    } else {
        match_unkeyed_doc_objs(tx, &list_id, &prev_unkeyed, &unkeyed_ops, elem_kind)?
    };

    // Remove deleted keyed subitems
    for id in &prev_order {
        if !next_by_id.contains_key(id) {
            if let Some((idx, _, _)) = resolve_entity_in_list(tx, &list_id, id, list_key)? {
                tx.delete(&list_id, idx)
                    .map_err(|e| err("WRITE_ERROR", e))?;
            }
        }
    }

    // Update modified keyed subitems field-by-field (add-wins if deleted remotely) & append added
    for item in next_arr {
        let Some(next_m) = item.as_object() else {
            continue;
        };
        let Some(id) = non_blank_id(next_m) else {
            continue;
        };
        if let Some(prev_m) = prev_by_id.get(id) {
            if *prev_m != next_m {
                if let Some((_, doc_item, _)) = resolve_entity_in_list(tx, &list_id, id, list_key)?
                {
                    diff_child_fields(tx, &doc_item, prev_m, next_m, elem_kind)?;
                } else {
                    let at = tx.length(&list_id);
                    insert_json_elem(tx, &list_id, at, item, elem_kind, 0)?;
                }
            }
        } else if resolve_entity_in_list(tx, &list_id, id, list_key)?.is_none() {
            let at = tx.length(&list_id);
            insert_json_elem(tx, &list_id, at, item, elem_kind, 0)?;
        }
    }

    // Apply unkeyed / blank-ID child edits, deletions, and additions
    apply_unkeyed_ops_to_list(
        tx,
        &list_id,
        &prev_unkeyed,
        &unkeyed_ops,
        &unkeyed_doc_objs,
        elem_kind,
        |tx, doc_item, prev_m, next_m| diff_child_fields(tx, doc_item, prev_m, next_m, elem_kind),
        |tx, list_id, at, obj| {
            insert_json_elem(tx, list_id, at, &JsonValue::Object(obj.clone()), elem_kind, 0)
        },
    )?;

    if reordered {
        reorder_list_by_ids(tx, &list_id, &next_order, elem_kind)?;
    }
    Ok(())
}

/// Minimal-move Rule-11 reorder: computes the Longest Increasing Subsequence
/// (LIS) of items already in relative order and deletes+reinserts ONLY the
/// moved items outside the LIS, keeping every untouched item's Automerge ObjId
/// and `ObjType::Text` CRDT history intact.
fn reorder_list_by_ids(
    tx: &mut Transaction<'_>,
    list_id: &ObjId,
    desired_order: &[String],
    elem_kind: EntityKind,
) -> Result<(), String> {
    let mut rank_by_key: HashMap<String, usize> = HashMap::new();
    for (idx, raw_id) in desired_order.iter().enumerate() {
        rank_by_key.entry(raw_id.clone()).or_insert(idx);
        let canon = canonicalize_id(raw_id, MAX_ID_CHARS);
        rank_by_key.entry(canon).or_insert(idx);
    }

    // Collect (list_index, rank, raw_id) for map elements present in desired_order.
    let mut ranked: Vec<(usize, usize, String)> = Vec::new();
    for i in 0..tx.length(list_id) {
        if let Ok(Some((AmValue::Object(ObjType::Map), item_id))) = tx.get(list_id, i) {
            let raw_id = read_plain_id(tx, &item_id);
            let canon = canonicalize_id(&raw_id, MAX_ID_CHARS);
            if let Some(&r) = rank_by_key.get(&raw_id).or_else(|| rank_by_key.get(&canon)) {
                ranked.push((i, r, raw_id));
            }
        }
    }
    if ranked.len() <= 1 || ranked.windows(2).all(|w| w[0].1 < w[1].1) {
        return Ok(());
    }

    // Classic O(n^2) LIS over `ranked[k].1` (task/todo lists are tens-to-hundreds of items).
    let n = ranked.len();
    let mut dp = vec![1usize; n];
    let mut prev = vec![None::<usize>; n];
    let mut best_end = 0usize;
    for i in 0..n {
        for j in 0..i {
            if ranked[j].1 < ranked[i].1 && dp[j] + 1 > dp[i] {
                dp[i] = dp[j] + 1;
                prev[i] = Some(j);
            }
        }
        if dp[i] > dp[best_end] {
            best_end = i;
        }
    }
    let mut stay_positions = HashSet::new();
    let mut cur = Some(best_end);
    while let Some(idx) = cur {
        stay_positions.insert(idx);
        cur = prev[idx];
    }

    // Collect moved items (rank, snapshot) and delete ONLY moved items from back to front.
    let mut to_move_indices: Vec<usize> = Vec::new();
    let mut moved_items: Vec<(usize, JsonValue)> = Vec::new();
    for (pos, &(list_idx, r, _)) in ranked.iter().enumerate() {
        if !stay_positions.contains(&pos) {
            if let Ok(Some((AmValue::Object(ObjType::Map), item_id))) = tx.get(list_id, list_idx) {
                let snap = read_map_to_json(tx, &item_id)?;
                to_move_indices.push(list_idx);
                moved_items.push((r, snap));
            }
        }
    }
    to_move_indices.sort_unstable();
    for &idx in to_move_indices.iter().rev() {
        tx.delete(list_id, idx).map_err(|e| err("WRITE_ERROR", e))?;
    }

    // Insert moved items in ascending desired rank right before the first surviving
    // element with a larger rank (leaving untouched/remote items in place).
    moved_items.sort_by_key(|(r, _)| *r);
    for (target_rank, snap) in moved_items {
        let len = tx.length(list_id);
        let mut insert_at = len;
        for i in 0..len {
            if let Ok(Some((AmValue::Object(ObjType::Map), item_id))) = tx.get(list_id, i) {
                let raw_id = read_plain_id(tx, &item_id);
                let canon = canonicalize_id(&raw_id, MAX_ID_CHARS);
                if let Some(&r) = rank_by_key.get(&raw_id).or_else(|| rank_by_key.get(&canon)) {
                    if r > target_rank {
                        insert_at = i;
                        break;
                    }
                }
            }
        }
        insert_json_elem(tx, list_id, insert_at, &snap, elem_kind, 0)?;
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
