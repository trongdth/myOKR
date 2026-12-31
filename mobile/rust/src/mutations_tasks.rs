//! Rule-11 in-place Automerge mutation implementations for Tasks and Pomodoro History.

use std::collections::{HashMap, HashSet};

use automerge::transaction::{Transactable, Transaction};
use automerge::{Automerge, ObjId, ObjType, ReadDoc, Value as AmValue};
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::doc_codec::{
    assert_id_is_free, canonicalize_id, ensure_child_list, ensure_root_list, err, get_root_list,
    insert_json_elem, is_unsafe_key, json_as_i64, json_is_finite_number, put_json_field,
    put_or_update_prose, put_text_lww, read_bool, read_i64, read_map_to_json, read_plain_id,
    read_plain_str, resolve_entity_in_list, run_tx, EntityKind, MAX_ID_CHARS,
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

fn non_blank_id(obj: &JsonMap<String, JsonValue>) -> Option<&str> {
    obj.get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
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
    },
}

/// Plans minimal in-place operations for unkeyed (missing or blank `id`) tasks:
/// aligns unchanged entries via LCS exact-content anchors so deleting an earlier
/// unkeyed task preserves the Automerge `ObjId` of later surviving unkeyed tasks,
/// then diffs/deletes/inserts only the unmatched gaps between anchors.
fn plan_unkeyed_ops<'a>(
    prev: &[&'a JsonMap<String, JsonValue>],
    next: &[&'a JsonMap<String, JsonValue>],
) -> Vec<UnkeyedOp<'a>> {
    let m = prev.len();
    let n = next.len();
    let mut dp = vec![vec![0usize; n + 1]; m + 1];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            dp[i][j] = if prev[i] == next[j] {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }

    let mut anchors: Vec<(usize, usize)> = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < m && j < n {
        if prev[i] == next[j] {
            anchors.push((i, j));
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    anchors.push((m, n));

    let mut ops = Vec::new();
    let (mut p_cursor, mut n_cursor) = (0, 0);
    for (p_end, n_end) in anchors {
        let p_gap = p_end - p_cursor;
        let n_gap = n_end - n_cursor;
        let paired = p_gap.min(n_gap);
        for k in 0..paired {
            ops.push(UnkeyedOp::Patch {
                prev_idx: p_cursor + k,
                prev: prev[p_cursor + k],
                next: next[n_cursor + k],
            });
        }
        for pi in (p_cursor + paired)..p_end {
            ops.push(UnkeyedOp::Delete { prev_idx: pi });
        }
        for ni in (n_cursor + paired)..n_end {
            ops.push(UnkeyedOp::Insert { next: next[ni] });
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

fn match_unkeyed_doc_objs(
    tx: &Transaction<'_>,
    tasks_id: &ObjId,
    prev_unkeyed: &[&JsonMap<String, JsonValue>],
) -> Result<Vec<Option<ObjId>>, String> {
    if prev_unkeyed.is_empty() {
        return Ok(Vec::new());
    }
    let mut doc_unkeyed: Vec<(ObjId, JsonValue)> = Vec::new();
    for i in 0..tx.length(tasks_id) {
        if let Ok(Some((AmValue::Object(ObjType::Map), item_id))) = tx.get(tasks_id, i) {
            if read_plain_id(tx, &item_id).trim().is_empty() {
                let val = read_map_to_json(tx, &item_id)?;
                doc_unkeyed.push((item_id, val));
            }
        }
    }

    let mut claimed = vec![false; doc_unkeyed.len()];
    let mut matched: Vec<Option<ObjId>> = vec![None; prev_unkeyed.len()];

    // Pass 1a: exact content match in relative order (resilient to concurrent unkeyed inserts).
    let mut next_search = 0usize;
    for (pi, prev_obj) in prev_unkeyed.iter().enumerate() {
        let found = (next_search..doc_unkeyed.len())
            .chain(0..next_search)
            .find(|&di| {
                !claimed[di]
                    && doc_unkeyed[di]
                        .1
                        .as_object()
                        .map(|m| m == *prev_obj)
                        .unwrap_or(false)
            });
        if let Some(di) = found {
            claimed[di] = true;
            matched[pi] = Some(doc_unkeyed[di].0.clone());
            next_search = di + 1;
        }
    }

    // Pass 1b: subset match where every field stored on disk equals `prev_obj`
    // (handles Dart `normalizeTask` injecting defaults like `"bucket": "backlog"`
    // that legacy unkeyed tasks omit on disk).
    next_search = 0;
    for (pi, prev_obj) in prev_unkeyed.iter().enumerate() {
        if matched[pi].is_some() {
            continue;
        }
        let found = (next_search..doc_unkeyed.len())
            .chain(0..next_search)
            .find(|&di| {
                !claimed[di]
                    && doc_unkeyed[di]
                        .1
                        .as_object()
                        .map(|m| {
                            !m.is_empty()
                                && m.iter().all(|(k, v)| prev_obj.get(k) == Some(v))
                        })
                        .unwrap_or(false)
            });
        if let Some(di) = found {
            claimed[di] = true;
            matched[pi] = Some(doc_unkeyed[di].0.clone());
            next_search = di + 1;
        }
    }

    // Pass 2: positional fallback for unkeyed entries concurrently modified on remote.
    for slot in &mut matched {
        if slot.is_none() {
            if let Some(di) = (0..doc_unkeyed.len()).find(|&di| !claimed[di]) {
                claimed[di] = true;
                *slot = Some(doc_unkeyed[di].0.clone());
            }
        }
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
            match_unkeyed_doc_objs(tx, &tasks_id, &prev_unkeyed)?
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
        if !unkeyed_ops.is_empty() {
            let mut delete_objs: HashSet<ObjId> = HashSet::new();
            for op in &unkeyed_ops {
                match op {
                    UnkeyedOp::Patch {
                        prev_idx,
                        prev,
                        next,
                    } => {
                        if let Some(Some(doc_obj)) = unkeyed_doc_objs.get(*prev_idx) {
                            diff_task_fields(tx, doc_obj, prev, next)?;
                        } else {
                            append_clean_task(tx, &tasks_id, next)?;
                        }
                    }
                    UnkeyedOp::Delete { prev_idx } => {
                        if let Some(Some(doc_obj)) = unkeyed_doc_objs.get(*prev_idx) {
                            delete_objs.insert(doc_obj.clone());
                        }
                    }
                    UnkeyedOp::Insert { next } => {
                        append_clean_task(tx, &tasks_id, next)?;
                    }
                }
            }
            if !delete_objs.is_empty() {
                for i in (0..tx.length(&tasks_id)).rev() {
                    if let Ok(Some((AmValue::Object(ObjType::Map), item_id))) =
                        tx.get(&tasks_id, i)
                    {
                        if delete_objs.contains(&item_id) {
                            tx.delete(&tasks_id, i)
                                .map_err(|e| err("WRITE_ERROR", e))?;
                        }
                    }
                }
            }
        }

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

fn diff_id_sublist(
    tx: &mut Transaction<'_>,
    parent_obj: &ObjId,
    list_key: &str,
    prev_arr: &[JsonValue],
    next_arr: &[JsonValue],
    elem_kind: EntityKind,
) -> Result<(), String> {
    let list_id = ensure_child_list(tx, parent_obj, list_key)?;
    let mut prev_by_id: HashMap<String, &JsonMap<String, JsonValue>> = HashMap::new();
    let mut prev_order: Vec<String> = Vec::new();
    for v in prev_arr {
        if let Some(m) = v.as_object() {
            if let Some(id) = m.get("id").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                prev_by_id.insert(id.to_owned(), m);
                prev_order.push(id.to_owned());
            }
        }
    }
    let mut next_by_id: HashMap<String, &JsonMap<String, JsonValue>> = HashMap::new();
    let mut next_order: Vec<String> = Vec::new();
    for v in next_arr {
        if let Some(m) = v.as_object() {
            if let Some(id) = m.get("id").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                next_by_id.insert(id.to_owned(), m);
                next_order.push(id.to_owned());
            }
        }
    }

    // Remove deleted subitems
    for id in &prev_order {
        if !next_by_id.contains_key(id) {
            if let Some((idx, _, _)) = resolve_entity_in_list(tx, &list_id, id, list_key)? {
                tx.delete(&list_id, idx)
                    .map_err(|e| err("WRITE_ERROR", e))?;
            }
        }
    }

    // Update modified subitems field-by-field & append added subitems
    for item in next_arr {
        let Some(next_m) = item.as_object() else {
            continue;
        };
        let Some(id) = next_m.get("id").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some(prev_m) = prev_by_id.get(id) {
            if *prev_m != next_m {
                if let Some((_, doc_item, _)) = resolve_entity_in_list(tx, &list_id, id, list_key)? {
                    for (k, v) in next_m {
                        if prev_m.get(k) != Some(v) {
                            put_json_field(tx, &doc_item, k, v, elem_kind, 0)?;
                        }
                    }
                    for k in prev_m.keys() {
                        if !next_m.contains_key(k) {
                            let _ = tx.delete(&doc_item, k.as_str());
                        }
                    }
                }
            }
        } else if resolve_entity_in_list(tx, &list_id, id, list_key)?.is_none() {
            let at = tx.length(&list_id);
            insert_json_elem(tx, &list_id, at, item, elem_kind, 0)?;
        }
    }

    let surviving_prev: Vec<&String> = prev_order
        .iter()
        .filter(|id| next_by_id.contains_key(*id))
        .collect();
    let surviving_next: Vec<&String> = next_order
        .iter()
        .filter(|id| prev_by_id.contains_key(*id))
        .collect();
    if surviving_prev != surviving_next {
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
