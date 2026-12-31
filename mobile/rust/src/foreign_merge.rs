//! Rule-6 foreign-history merge protection (`shares_history` and fail-closed
//! `fold_local_into_remote`), ported 1-for-1 from Desktop `src/lib/foreign-merge.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};

use automerge::transaction::Transactable;
use automerge::{Automerge, ChangeHash, ObjId, ObjType, ReadDoc, ScalarValue, Value as AmValue, ROOT};
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::doc_codec::{
    canonical_json_number_from_f64, cycle_beats, ensure_root_list, err, get_root_list,
    insert_json_elem, is_unsafe_key, json_as_i64, put_json_field, put_text_lww, read_plain_str,
    replace_json_elem, run_tx, EntityKind, MAX_DEPTH, MAX_SAFE_INT,
};
use crate::time_utils::session_minutes_from_iso;

const FOLD_MESSAGE: &str = "Merge local data into a remote doc with no shared history";

const OWN_RULE_KEYS: &[&str] = &[
    "cycles",
    "objectives",
    "keyResults",
    "reviews",
    "tasks",
    "habits",
    "history",
    "timerState",
];

/// JS `Object.prototype` member names mirrored from Desktop `foreign-merge.ts:180`
/// so generic list folding matches `first-sync-fold.spec.ts` behavior.
const OBJECT_PROTO_KEYS: &[&str] = &[
    "toString",
    "valueOf",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
];

fn has_all_heads(doc: &Automerge, heads: &[ChangeHash]) -> bool {
    // Vacuously true when `heads` is empty (an empty doc is not treated as foreign,
    // matching Desktop `Automerge.hasHeads(doc, []) === true`).
    heads.iter().all(|h| doc.get_change_meta_by_hash(h).is_some())
}

/// True when the two docs share at least one change (common ancestor, one is
/// ahead of the other, or either doc is empty). Symmetric in argument order.
pub fn shares_history(a: &Automerge, b: &Automerge) -> bool {
    if has_all_heads(a, &b.get_heads()) {
        return true;
    }
    if has_all_heads(b, &a.get_heads()) {
        return true;
    }
    let (small, large) = if a.stats().num_changes <= b.stats().num_changes {
        (a, b)
    } else {
        (b, a)
    };
    for meta in small.get_changes_meta(&[]) {
        if large.get_change_meta_by_hash(&meta.hash).is_some() {
            return true;
        }
    }
    false
}

/// Strictly converts an Automerge document root to plain JSON, failing closed
/// on any unrepresentable value (`ScalarValue::Unknown`, `Bytes`, non-finite `F64`,
/// or `Int`/`Uint` outside JS safe integer range) rather than silently mapping to `null`.
fn read_doc_strict(doc: &Automerge) -> Result<JsonMap<String, JsonValue>, String> {
    match read_obj_strict(doc, &ROOT, ObjType::Map, 0)? {
        JsonValue::Object(map) => Ok(map),
        _ => Err(err("FOREIGN_MERGE_UNREPRESENTABLE", "Document root is not a map")),
    }
}

fn read_obj_strict(
    doc: &Automerge,
    id: &ObjId,
    obj_type: ObjType,
    depth: usize,
) -> Result<JsonValue, String> {
    if depth > MAX_DEPTH {
        return Err(err(
            "FOREIGN_MERGE_UNREPRESENTABLE",
            "Document nesting exceeds maximum depth",
        ));
    }
    match obj_type {
        ObjType::Text => {
            let s = doc.text(id).map_err(|e| err("READ_ERROR", e))?;
            Ok(JsonValue::String(s))
        }
        ObjType::List => {
            let len = doc.length(id);
            let mut arr = Vec::with_capacity(len);
            for i in 0..len {
                match doc.get(id, i) {
                    Ok(Some((val, child_id))) => {
                        arr.push(read_val_strict(doc, val, child_id, depth + 1)?);
                    }
                    Ok(None) => arr.push(JsonValue::Null),
                    Err(e) => return Err(err("READ_ERROR", e)),
                }
            }
            Ok(JsonValue::Array(arr))
        }
        ObjType::Map | ObjType::Table => {
            let mut map = JsonMap::new();
            for key in doc.keys(id) {
                if let Ok(Some((val, child_id))) = doc.get(id, key.as_str()) {
                    map.insert(key, read_val_strict(doc, val, child_id, depth + 1)?);
                }
            }
            Ok(JsonValue::Object(map))
        }
    }
}

fn read_val_strict(
    doc: &Automerge,
    val: AmValue<'_>,
    id: ObjId,
    depth: usize,
) -> Result<JsonValue, String> {
    match val {
        AmValue::Object(obj_type) => read_obj_strict(doc, &id, obj_type, depth),
        AmValue::Scalar(s) => match s.as_ref() {
            ScalarValue::Null => Ok(JsonValue::Null),
            ScalarValue::Boolean(b) => Ok(JsonValue::Bool(*b)),
            ScalarValue::Str(smol) => Ok(JsonValue::String(smol.to_string())),
            ScalarValue::Int(i) => {
                if *i < -MAX_SAFE_INT || *i > MAX_SAFE_INT {
                    return Err(err(
                        "FOREIGN_MERGE_UNREPRESENTABLE",
                        format!("64-bit integer {i} exceeds safe JSON range"),
                    ));
                }
                Ok(JsonValue::Number((*i).into()))
            }
            ScalarValue::Uint(u) => {
                if *u > MAX_SAFE_INT as u64 {
                    return Err(err(
                        "FOREIGN_MERGE_UNREPRESENTABLE",
                        format!("64-bit unsigned integer {u} exceeds safe JSON range"),
                    ));
                }
                Ok(JsonValue::Number((*u).into()))
            }
            ScalarValue::F64(f) => canonical_json_number_from_f64(*f)
                .map(JsonValue::Number)
                .ok_or_else(|| {
                    err(
                        "FOREIGN_MERGE_UNREPRESENTABLE",
                        format!("Non-finite float {f} cannot be folded safely"),
                    )
                }),
            ScalarValue::Counter(c) => {
                let v = i64::from(c);
                if v < -MAX_SAFE_INT || v > MAX_SAFE_INT {
                    return Err(err(
                        "FOREIGN_MERGE_UNREPRESENTABLE",
                        format!("Counter {v} exceeds safe JSON range"),
                    ));
                }
                Ok(JsonValue::Number(v.into()))
            }
            ScalarValue::Timestamp(ts) => {
                if *ts < -MAX_SAFE_INT || *ts > MAX_SAFE_INT {
                    return Err(err(
                        "FOREIGN_MERGE_UNREPRESENTABLE",
                        format!("Timestamp {ts} exceeds safe JSON range"),
                    ));
                }
                Ok(JsonValue::Number((*ts).into()))
            }
            ScalarValue::Bytes(_) => Err(err(
                "FOREIGN_MERGE_UNREPRESENTABLE",
                "Raw binary bytes cannot be folded safely",
            )),
            ScalarValue::Unknown { type_code, .. } => Err(err(
                "FOREIGN_MERGE_UNREPRESENTABLE",
                format!("Unknown Automerge scalar type code {type_code}"),
            )),
        },
    }
}

/// Returns the trimmed-non-blank `id` string if present on a JSON object.
fn item_id(val: &JsonValue) -> Option<&str> {
    let s = val.as_object()?.get("id")?.as_str()?;
    if s.trim().is_empty() {
        None
    } else {
        Some(s)
    }
}

/// Canonical JSON with every nested object's keys sorted lexicographically and
/// integral floats canonicalized to integers (matches Desktop `contentKey`).
fn content_key(val: &JsonValue) -> String {
    let sorted = sort_json_value(val);
    serde_json::to_string(&sorted).unwrap_or_default()
}

fn sort_json_value(val: &JsonValue) -> JsonValue {
    match val {
        JsonValue::Object(map) => {
            let ordered: BTreeMap<&str, JsonValue> = map
                .iter()
                .map(|(k, v)| (k.as_str(), sort_json_value(v)))
                .collect();
            let mut out = JsonMap::new();
            for (k, v) in ordered {
                out.insert(k.to_owned(), v);
            }
            JsonValue::Object(out)
        }
        JsonValue::Array(arr) => JsonValue::Array(arr.iter().map(sort_json_value).collect()),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                JsonValue::Number(i.into())
            } else if let Some(u) = n.as_u64() {
                JsonValue::Number(u.into())
            } else if let Some(f) = n.as_f64() {
                canonical_json_number_from_f64(f)
                    .map(JsonValue::Number)
                    .unwrap_or(JsonValue::Null)
            } else {
                val.clone()
            }
        }
        _ => val.clone(),
    }
}

fn month_key(c: &JsonValue) -> Option<(i64, i64)> {
    let obj = c.as_object()?;
    let month = json_as_i64(obj.get("month")?)?;
    let year = json_as_i64(obj.get("year")?)?;
    Some((year, month))
}

fn num_f64(v: Option<&JsonValue>) -> f64 {
    match v.and_then(|x| x.as_f64()) {
        Some(f) if f.is_finite() => f,
        _ => 0.0,
    }
}

fn is_draft_review(r: &JsonValue) -> bool {
    let Some(obj) = r.as_object() else {
        return true;
    };
    match obj.get("completedAt") {
        None | Some(JsonValue::Null) => true,
        Some(JsonValue::String(s)) => s.is_empty(),
        Some(JsonValue::Bool(b)) => !*b,
        Some(JsonValue::Number(n)) => n.as_f64().map(|f| f == 0.0 || !f.is_finite()).unwrap_or(true),
        _ => false,
    }
}

fn review_week(r: &JsonValue) -> Option<&str> {
    let s = r.as_object()?.get("weekStartDate")?.as_str()?;
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn remap_cycle_id(item: &mut JsonValue, remap: &HashMap<String, String>) {
    if let Some(obj) = item.as_object_mut() {
        if let Some(to) = obj
            .get("cycleId")
            .and_then(|v| v.as_str())
            .and_then(|cid| remap.get(cid))
            .cloned()
        {
            obj.insert("cycleId".to_owned(), JsonValue::String(to));
        }
    }
}

fn session_key(s: &JsonValue) -> String {
    let obj = match s.as_object() {
        Some(o) => o,
        None => return String::new(),
    };
    let field = |k: &str| -> String {
        match obj.get(k) {
            None | Some(JsonValue::Null) => String::new(),
            Some(JsonValue::String(v)) => v.clone(),
            Some(other) => other.to_string(),
        }
    };
    // Match JS template literal `${s.startedAt}|${s.endedAt}|${s.type}|${s.taskId ?? ''}`
    let js_field = |k: &str| -> String {
        match obj.get(k) {
            None => "undefined".to_owned(),
            Some(JsonValue::Null) => "null".to_owned(),
            Some(JsonValue::String(v)) => v.clone(),
            Some(other) => other.to_string(),
        }
    };
    format!(
        "{}|{}|{}|{}",
        js_field("startedAt"),
        js_field("endedAt"),
        js_field("type"),
        field("taskId")
    )
}

fn swap_review_id(have_ids: &mut HashSet<String>, was: &JsonValue, now: &JsonValue) {
    if let Some(id) = item_id(was) {
        have_ids.remove(id);
    }
    if let Some(id) = item_id(now) {
        have_ids.insert(id.to_owned());
    }
}

fn ensure_view_list<'a>(
    tx: &mut automerge::transaction::Transaction<'_>,
    view: &'a mut JsonMap<String, JsonValue>,
    key: &str,
) -> Result<(ObjId, &'a mut Vec<JsonValue>), String> {
    if !view.get(key).map(|v| v.is_array()).unwrap_or(false) {
        let list_id = tx
            .put_object(ROOT, key, ObjType::List)
            .map_err(|e| err("WRITE_ERROR", e))?;
        view.insert(key.to_owned(), JsonValue::Array(Vec::new()));
        let arr = view
            .get_mut(key)
            .and_then(|v| v.as_array_mut())
            .ok_or_else(|| err("INTERNAL", "view list missing"))?;
        return Ok((list_id, arr));
    }
    let list_id = ensure_root_list(tx, key)?;
    let arr = view
        .get_mut(key)
        .and_then(|v| v.as_array_mut())
        .ok_or_else(|| err("INTERNAL", "view list missing"))?;
    Ok((list_id, arr))
}

fn push_missing(
    tx: &mut automerge::transaction::Transaction<'_>,
    view: &mut JsonMap<String, JsonValue>,
    key: &str,
    items: Option<&JsonValue>,
    elem_kind: EntityKind,
    remap: Option<&HashMap<String, String>>,
) -> Result<(), String> {
    let Some(JsonValue::Array(src)) = items else {
        return Ok(());
    };
    if src.is_empty() {
        return Ok(());
    }
    let (list_id, view_list) = ensure_view_list(tx, view, key)?;

    let mut have_ids = HashSet::new();
    let mut have_content = HashSet::new();
    for existing in view_list.iter() {
        if let Some(id) = item_id(existing) {
            have_ids.insert(id.to_owned());
        } else {
            have_content.insert(content_key(existing));
        }
    }

    let mut fresh = Vec::new();
    for item in src {
        let mut cloned = item.clone();
        if let Some(map) = remap {
            remap_cycle_id(&mut cloned, map);
        }
        if let Some(id) = item_id(&cloned) {
            if have_ids.contains(id) {
                continue;
            }
            have_ids.insert(id.to_owned());
        } else {
            let ck = content_key(&cloned);
            if have_content.contains(&ck) {
                continue;
            }
            have_content.insert(ck);
        }
        fresh.push(cloned);
    }

    let base_len = tx.length(&list_id);
    for (offset, item) in fresh.iter().enumerate() {
        insert_json_elem(tx, &list_id, base_len + offset, item, elem_kind, 0)?;
    }
    view_list.extend(fresh);
    Ok(())
}

fn fold_cycles(
    tx: &mut automerge::transaction::Transaction<'_>,
    view: &mut JsonMap<String, JsonValue>,
    items: Option<&JsonValue>,
    extra_with_goals: Option<&HashSet<String>>,
) -> Result<HashMap<String, String>, String> {
    let mut remap = HashMap::new();
    let Some(JsonValue::Array(src)) = items else {
        return Ok(remap);
    };
    if src.is_empty() {
        return Ok(remap);
    }

    let mut with_goals = HashSet::new();
    if let Some(extra) = extra_with_goals {
        with_goals.extend(extra.iter().cloned());
    }
    if let Some(JsonValue::Array(objs)) = view.get("objectives") {
        for o in objs {
            if let Some(cid) = o.as_object().and_then(|m| m.get("cycleId")).and_then(|v| v.as_str()) {
                with_goals.insert(cid.to_owned());
            }
        }
    }

    let (list_id, view_list) = ensure_view_list(tx, view, "cycles")?;
    let mut have_ids = HashSet::new();
    let mut have_content = HashSet::new();
    // Per (year, month), remote cycle winner: (id, createdAt)
    let mut adopt: HashMap<(i64, i64), (String, String)> = HashMap::new();

    for c in view_list.iter() {
        let Some(id) = item_id(c) else {
            have_content.insert(content_key(c));
            continue;
        };
        have_ids.insert(id.to_owned());
        if let Some(mk) = month_key(c) {
            let created = c
                .as_object()
                .and_then(|m| m.get("createdAt"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_owned();
            let replace = match adopt.get(&mk) {
                None => true,
                Some((prev_id, prev_created)) => {
                    cycle_beats(id, &created, prev_id, prev_created, &with_goals)
                }
            };
            if replace {
                adopt.insert(mk, (id.to_owned(), created));
            }
        }
    }

    let mut fresh = Vec::new();
    for c in src {
        if let Some(id) = item_id(c) {
            if have_ids.contains(id) {
                continue;
            }
            if let Some(mk) = month_key(c) {
                if let Some((twin_id, _)) = adopt.get(&mk) {
                    remap.insert(id.to_owned(), twin_id.clone());
                    continue;
                }
            }
            have_ids.insert(id.to_owned());
        } else {
            let ck = content_key(c);
            if have_content.contains(&ck) {
                continue;
            }
            have_content.insert(ck);
        }
        fresh.push(c.clone());
    }

    let base_len = tx.length(&list_id);
    for (offset, item) in fresh.iter().enumerate() {
        insert_json_elem(tx, &list_id, base_len + offset, item, EntityKind::Cycle, 0)?;
    }
    view_list.extend(fresh);
    Ok(remap)
}

fn fold_reviews(
    tx: &mut automerge::transaction::Transaction<'_>,
    view: &mut JsonMap<String, JsonValue>,
    items: Option<&JsonValue>,
    cycle_ids: &HashMap<String, String>,
) -> Result<(), String> {
    let Some(JsonValue::Array(src)) = items else {
        return Ok(());
    };
    if src.is_empty() {
        return Ok(());
    }
    let (list_id, view_list) = ensure_view_list(tx, view, "reviews")?;

    let mut have_ids = HashSet::new();
    let mut have_content = HashSet::new();
    let mut at_week: HashMap<String, usize> = HashMap::new();
    for (i, r) in view_list.iter().enumerate() {
        if let Some(id) = item_id(r) {
            have_ids.insert(id.to_owned());
        } else {
            have_content.insert(content_key(r));
        }
        if let Some(week) = review_week(r) {
            let take = match at_week.get(week) {
                None => true,
                Some(&at) => is_draft_review(&view_list[at]) && !is_draft_review(r),
            };
            if take {
                at_week.insert(week.to_owned(), i);
            }
        }
    }

    let mut fresh: Vec<JsonValue> = Vec::new();
    let mut fresh_at_week: HashMap<String, usize> = HashMap::new();

    for raw_item in src {
        let mut item = raw_item.clone();
        remap_cycle_id(&mut item, cycle_ids);
        let week = review_week(&item).map(|s| s.to_owned());

        if let Some(ref w) = week {
            if let Some(&at) = at_week.get(w) {
                if is_draft_review(&view_list[at]) && !is_draft_review(&item) {
                    swap_review_id(&mut have_ids, &view_list[at], &item);
                    replace_json_elem(tx, &list_id, at, &item, EntityKind::Review, 0)?;
                    view_list[at] = item;
                }
                continue;
            }
            if let Some(&earlier) = fresh_at_week.get(w) {
                if is_draft_review(&fresh[earlier]) && !is_draft_review(&item) {
                    swap_review_id(&mut have_ids, &fresh[earlier], &item);
                    fresh[earlier] = item;
                }
                continue;
            }
        }

        if let Some(id) = item_id(&item) {
            if have_ids.contains(id) {
                continue;
            }
            have_ids.insert(id.to_owned());
        } else {
            let ck = content_key(&item);
            if have_content.contains(&ck) {
                continue;
            }
            have_content.insert(ck);
        }
        if let Some(w) = week {
            fresh_at_week.insert(w, fresh.len());
        }
        fresh.push(item);
    }

    let base_len = tx.length(&list_id);
    for (offset, item) in fresh.iter().enumerate() {
        insert_json_elem(tx, &list_id, base_len + offset, item, EntityKind::Review, 0)?;
    }
    view_list.extend(fresh);
    Ok(())
}

fn fold_history(
    tx: &mut automerge::transaction::Transaction<'_>,
    view: &mut JsonMap<String, JsonValue>,
    items: Option<&JsonValue>,
) -> Result<(), String> {
    let Some(JsonValue::Array(src)) = items else {
        return Ok(());
    };
    if src.is_empty() {
        return Ok(());
    }
    let (list_id, view_list) = ensure_view_list(tx, view, "history")?;

    let mut at_date: HashMap<String, usize> = HashMap::new();
    let mut have_content = HashSet::new();
    for (i, day) in view_list.iter().enumerate() {
        if let Some(date) = day.as_object().and_then(|m| m.get("date")).and_then(|v| v.as_str()) {
            at_date.entry(date.to_owned()).or_insert(i);
        } else {
            have_content.insert(content_key(day));
        }
    }

    let mut fresh: Vec<JsonValue> = Vec::new();
    let mut fresh_by_date: HashMap<String, usize> = HashMap::new();

    for rec in src {
        let Some(date) = rec.as_object().and_then(|m| m.get("date")).and_then(|v| v.as_str()) else {
            let ck = content_key(rec);
            if have_content.contains(&ck) {
                continue;
            }
            have_content.insert(ck);
            fresh.push(rec.clone());
            continue;
        };

        if let Some(&at) = at_date.get(date) {
            let draft_day_id = match tx.get(&list_id, at) {
                Ok(Some((AmValue::Object(ObjType::Map), id))) => Some(id),
                _ => None,
            };
            unite_day(tx, draft_day_id.as_ref(), &mut view_list[at], rec)?;
        } else if let Some(&earlier) = fresh_by_date.get(date) {
            unite_day(tx, None, &mut fresh[earlier], rec)?;
        } else {
            fresh_by_date.insert(date.to_owned(), fresh.len());
            fresh.push(rec.clone());
        }
    }

    let base_len = tx.length(&list_id);
    for (offset, item) in fresh.iter().enumerate() {
        insert_json_elem(tx, &list_id, base_len + offset, item, EntityKind::History, 0)?;
    }
    view_list.extend(fresh);
    Ok(())
}

fn unite_day(
    tx: &mut automerge::transaction::Transaction<'_>,
    draft_day_id: Option<&ObjId>,
    day: &mut JsonValue,
    rec: &JsonValue,
) -> Result<(), String> {
    let Some(day_obj) = day.as_object_mut() else {
        return Ok(());
    };
    let Some(rec_obj) = rec.as_object() else {
        return Ok(());
    };

    let mut seen = HashSet::new();
    if let Some(JsonValue::Array(have)) = day_obj.get("sessions") {
        for s in have {
            if !s.is_null() {
                seen.insert(session_key(s));
            }
        }
    }

    let mut fresh_sessions = Vec::new();
    let mut focus_added: i64 = 0;
    let mut minutes_added: i64 = 0;
    if let Some(JsonValue::Array(rec_sessions)) = rec_obj.get("sessions") {
        for s in rec_sessions {
            if s.is_null() {
                continue;
            }
            let sk = session_key(s);
            if seen.contains(&sk) {
                continue;
            }
            seen.insert(sk);
            if s.as_object()
                .and_then(|m| m.get("type"))
                .and_then(|v| v.as_str())
                == Some("focus")
            {
                focus_added += 1;
                let started = s
                    .as_object()
                    .and_then(|m| m.get("startedAt"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let ended = s
                    .as_object()
                    .and_then(|m| m.get("endedAt"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                minutes_added += session_minutes_from_iso(started, ended);
            }
            fresh_sessions.push(s.clone());
        }
    }

    if !fresh_sessions.is_empty() {
        let needs_list = !day_obj.get("sessions").map(|v| v.is_array()).unwrap_or(false);
        if needs_list {
            day_obj.insert("sessions".to_owned(), JsonValue::Array(Vec::new()));
        }
        if let Some(draft_id) = draft_day_id {
            let sessions_id = match tx.get(draft_id, "sessions") {
                Ok(Some((AmValue::Object(ObjType::List), id))) if !needs_list => id,
                _ => tx
                    .put_object(draft_id, "sessions", ObjType::List)
                    .map_err(|e| err("WRITE_ERROR", e))?,
            };
            let base = tx.length(&sessions_id);
            for (offset, s) in fresh_sessions.iter().enumerate() {
                insert_json_elem(tx, &sessions_id, base + offset, s, EntityKind::Session, 0)?;
            }
        }
        if let Some(JsonValue::Array(day_sessions)) = day_obj.get_mut("sessions") {
            day_sessions.extend(fresh_sessions);
        }
    }

    let next_pomos =
        (num_f64(day_obj.get("completedPomodoros")) + focus_added as f64).max(num_f64(rec_obj.get("completedPomodoros")));
    let next_mins =
        (num_f64(day_obj.get("totalFocusMinutes")) + minutes_added as f64).max(num_f64(rec_obj.get("totalFocusMinutes")));
    let next_tasks =
        num_f64(day_obj.get("tasksCompleted")).max(num_f64(rec_obj.get("tasksCompleted")));

    set_day_number(tx, draft_day_id, day_obj, "completedPomodoros", next_pomos)?;
    set_day_number(tx, draft_day_id, day_obj, "totalFocusMinutes", next_mins)?;
    set_day_number(tx, draft_day_id, day_obj, "tasksCompleted", next_tasks)?;
    Ok(())
}

fn set_day_number(
    tx: &mut automerge::transaction::Transaction<'_>,
    draft_day_id: Option<&ObjId>,
    day_obj: &mut JsonMap<String, JsonValue>,
    key: &str,
    value: f64,
) -> Result<(), String> {
    if (value - num_f64(day_obj.get(key))).abs() == 0.0 {
        return Ok(());
    }
    let json_num = canonical_json_number_from_f64(value)
        .map(JsonValue::Number)
        .unwrap_or(JsonValue::Number(0.into()));
    day_obj.insert(key.to_owned(), json_num.clone());
    if let Some(draft_id) = draft_day_id {
        put_json_field(tx, draft_id, key, &json_num, EntityKind::History, 0)?;
    }
    Ok(())
}

fn fold_other(
    tx: &mut automerge::transaction::Transaction<'_>,
    view: &mut JsonMap<String, JsonValue>,
    key: &str,
    value: &JsonValue,
) -> Result<(), String> {
    if is_unsafe_key(key) {
        return Ok(());
    }
    let there = view.get(key);
    let should_copy = match there {
        None => true,
        Some(JsonValue::Null) => !value.is_null(),
        _ => false,
    };
    if should_copy {
        put_json_field(tx, &ROOT, key, value, EntityKind::Root, 0)?;
        view.insert(key.to_owned(), value.clone());
    } else if value.is_array()
        && there.map(|v| v.is_array()).unwrap_or(false)
        && !OBJECT_PROTO_KEYS.contains(&key)
    {
        push_missing(tx, view, key, Some(value), EntityKind::Generic, None)?;
    }
    Ok(())
}

/// Adopts `remote` as base and folds missing local items into it in place,
/// returning a new `Automerge` doc whose history extends `remote`. Fails closed
/// (`Err`) without mutating either input doc on any unrepresentable value.
pub fn fold_local_into_remote(local: &Automerge, remote: &Automerge) -> Result<Automerge, String> {
    let mine = read_doc_strict(local)?;
    let mut view = read_doc_strict(remote)?;
    let mut target = remote.clone();

    run_tx(&mut target, FOLD_MESSAGE, |tx| {
        let cycle_ids = fold_cycles(tx, &mut view, mine.get("cycles"), None)?;
        push_missing(
            tx,
            &mut view,
            "objectives",
            mine.get("objectives"),
            EntityKind::Objective,
            Some(&cycle_ids),
        )?;
        push_missing(
            tx,
            &mut view,
            "keyResults",
            mine.get("keyResults"),
            EntityKind::KeyResult,
            None,
        )?;
        fold_reviews(tx, &mut view, mine.get("reviews"), &cycle_ids)?;
        push_missing(tx, &mut view, "tasks", mine.get("tasks"), EntityKind::Task, None)?;
        push_missing(
            tx,
            &mut view,
            "habits",
            mine.get("habits"),
            EntityKind::Habit,
            None,
        )?;
        fold_history(tx, &mut view, mine.get("history"))?;

        // Keep local `timerState` if present in `mine` and different from remote (default null).
        if let Some(local_timer) = mine.get("timerState") {
            let remote_timer = view.get("timerState").unwrap_or(&JsonValue::Null);
            if content_key(local_timer) != content_key(remote_timer) {
                put_json_field(tx, &ROOT, "timerState", local_timer, EntityKind::Root, 0)?;
                view.insert("timerState".to_owned(), local_timer.clone());
            }
        }

        // Fold settings, walkthroughState, and any unknown future root keys generically.
        for (key, value) in &mine {
            if !OWN_RULE_KEYS.contains(&key.as_str()) {
                fold_other(tx, &mut view, key, value)?;
            }
        }
        Ok(())
    })?;

    Ok(target)
}

const RECONCILE_ROOT_KEYS: &[&str] = &[
    "cycles",
    "objectives",
    "keyResults",
    "reviews",
    "habits",
    "tasks",
    "history",
    "settings",
];

/// Reconciles Automerge root-level container creation conflicts after a
/// shared-history `doc.merge(&mut remote_doc)`.
///
/// Fails closed on any unrepresentable value (`read_doc_strict` / `read_val_strict`)
/// so losing branches are never silently discarded. When `cycles` conflicts and
/// remaps duplicate month cycles, remaps `cycleId` across BOTH winning and losing
/// `objectives` and `reviews` (including when `objectives`/`reviews` themselves
/// did not have a root conflict).
pub fn reconcile_root_collection_conflicts(doc: &mut Automerge) -> Result<(), String> {
    let mut conflicting_keys: Vec<&str> = Vec::new();
    for &key in RECONCILE_ROOT_KEYS {
        let all = doc.get_all(ROOT, key).map_err(|e| err("READ_ERROR", e))?;
        if all.len() > 1 {
            conflicting_keys.push(key);
        }
    }
    if conflicting_keys.is_empty() {
        return Ok(());
    }

    // Strictly validate winning root view (fail-closed on unrepresentable values).
    let mut view = read_doc_strict(doc)?;

    // Strictly snapshot every losing branch per conflicting key (fail-closed).
    let mut losing_snapshots: HashMap<String, Vec<JsonValue>> = HashMap::new();
    for &key in &conflicting_keys {
        let winner_id = match doc.get(ROOT, key).map_err(|e| err("READ_ERROR", e))? {
            Some((_, id)) => id,
            None => continue,
        };
        let all = doc.get_all(ROOT, key).map_err(|e| err("READ_ERROR", e))?;
        let mut losers = Vec::new();
        for (val, obj_id) in all {
            if obj_id == winner_id {
                continue;
            }
            let json_val = read_val_strict(doc, val, obj_id, 0)?;
            losers.push(json_val);
        }
        if !losers.is_empty() {
            losing_snapshots.insert(key.to_owned(), losers);
        }
    }
    if losing_snapshots.is_empty() {
        return Ok(());
    }

    // Collect cycleIds that have objectives across BOTH winning & losing branches
    // so `fold_cycles` picks the twin cycle that carries goals.
    let mut all_goal_cycles: HashSet<String> = HashSet::new();
    if let Some(losers) = losing_snapshots.get("objectives") {
        for loser in losers {
            if let Some(arr) = loser.as_array() {
                for o in arr {
                    if let Some(cid) = o.as_object().and_then(|m| m.get("cycleId")).and_then(|v| v.as_str()) {
                        all_goal_cycles.insert(cid.to_owned());
                    }
                }
            }
        }
    }

    let conflict_set: HashSet<&str> = conflicting_keys.iter().copied().collect();

    run_tx(doc, "Reconcile concurrent root collection conflicts", |tx| {
        let mut cycle_remap: HashMap<String, String> = HashMap::new();

        for &key in &conflicting_keys {
            if key == "settings" {
                let mut merged_settings = match view.get("settings") {
                    Some(JsonValue::Object(m)) => m.clone(),
                    _ => JsonMap::new(),
                };
                if let Some(losers) = losing_snapshots.get("settings") {
                    for loser in losers {
                        if let Some(lm) = loser.as_object() {
                            for (k, v) in lm {
                                if !is_unsafe_key(k) && !merged_settings.contains_key(k) {
                                    merged_settings.insert(k.clone(), v.clone());
                                }
                            }
                        }
                    }
                }
                let val = JsonValue::Object(merged_settings);
                put_json_field(tx, &ROOT, "settings", &val, EntityKind::Root, 0)?;
                view.insert("settings".to_owned(), val);
                continue;
            }

            // Rewrite winning list once to supersede the Automerge root conflict set,
            // remapping winning objectives/reviews too if `cycles` conflicted earlier.
            let mut win_arr = view
                .get(key)
                .cloned()
                .filter(|v| v.is_array())
                .unwrap_or_else(|| JsonValue::Array(Vec::new()));
            if !cycle_remap.is_empty() && matches!(key, "objectives" | "reviews") {
                if let Some(arr) = win_arr.as_array_mut() {
                    for item in arr.iter_mut() {
                        remap_cycle_id(item, &cycle_remap);
                    }
                }
            }
            put_json_field(tx, &ROOT, key, &win_arr, EntityKind::Root, 0)?;
            view.insert(key.to_owned(), win_arr);

            if let Some(losers) = losing_snapshots.get(key) {
                for loser in losers {
                    match key {
                        "cycles" => {
                            let r = fold_cycles(
                                tx,
                                &mut view,
                                Some(loser),
                                Some(&all_goal_cycles),
                            )?;
                            cycle_remap.extend(r);
                        }
                        "objectives" => {
                            push_missing(
                                tx,
                                &mut view,
                                "objectives",
                                Some(loser),
                                EntityKind::Objective,
                                Some(&cycle_remap),
                            )?;
                        }
                        "keyResults" => {
                            push_missing(
                                tx,
                                &mut view,
                                "keyResults",
                                Some(loser),
                                EntityKind::KeyResult,
                                None,
                            )?;
                        }
                        "reviews" => {
                            fold_reviews(tx, &mut view, Some(loser), &cycle_remap)?;
                        }
                        "habits" => {
                            push_missing(
                                tx,
                                &mut view,
                                "habits",
                                Some(loser),
                                EntityKind::Habit,
                                None,
                            )?;
                        }
                        "tasks" => {
                            push_missing(
                                tx,
                                &mut view,
                                "tasks",
                                Some(loser),
                                EntityKind::Task,
                                None,
                            )?;
                        }
                        "history" => {
                            fold_history(tx, &mut view, Some(loser))?;
                        }
                        _ => {}
                    }
                }
            }
        }

        // If `cycles` conflicted and remapped IDs, also update non-conflicting
        // `objectives` and `reviews` lists in-place so nothing is orphaned.
        if !cycle_remap.is_empty() {
            for list_key in ["objectives", "reviews"] {
                if conflict_set.contains(list_key) {
                    continue;
                }
                if let Some(list_id) = get_root_list(tx, list_key) {
                    for i in 0..tx.length(&list_id) {
                        if let Ok(Some((AmValue::Object(ObjType::Map), item_obj))) =
                            tx.get(&list_id, i)
                        {
                            if let Some(cid) = read_plain_str(tx, &item_obj, "cycleId") {
                                if let Some(new_cid) = cycle_remap.get(&cid) {
                                    put_text_lww(tx, &item_obj, "cycleId", new_cid)?;
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    })?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc_codec::read_map_to_json;
    use serde_json::json;

    const AT: &str = "2031-01-01T00:00:00.000Z";

    fn empty_state() -> JsonValue {
        json!({
            "cycles": [],
            "objectives": [],
            "keyResults": [],
            "reviews": [],
            "tasks": [],
            "history": [],
            "habits": [],
            "settings": { "focusDuration": 25 },
            "walkthroughState": "not_seen",
            "timerState": null
        })
    }

    fn doc_from_json(state: JsonValue) -> Automerge {
        let mut doc = Automerge::new();
        run_tx(&mut doc, "init", |tx| {
            if let JsonValue::Object(map) = &state {
                for (k, v) in map {
                    put_json_field(tx, &ROOT, k, v, EntityKind::Root, 0)?;
                }
            }
            Ok(())
        })
        .unwrap();
        doc
    }

    fn plain(doc: &Automerge) -> JsonValue {
        read_map_to_json(doc, &ROOT).unwrap()
    }

    fn ids(val: &JsonValue) -> Vec<String> {
        val.as_array()
            .unwrap()
            .iter()
            .map(|x| x["id"].as_str().unwrap().to_owned())
            .collect()
    }

    fn habit(id: &str, name: &str) -> JsonValue {
        json!({ "id": id, "name": name, "status": "in_progress", "ticks": [], "createdAt": AT, "updatedAt": AT })
    }

    fn cycle(id: &str, month: i64, year: i64) -> JsonValue {
        json!({ "id": id, "name": format!("{year}-{month}"), "month": month, "year": year, "isActive": false, "createdAt": AT })
    }

    fn objective(id: &str, cycle_id: &str) -> JsonValue {
        json!({ "id": id, "cycleId": cycle_id, "title": id, "order": 0, "createdAt": AT })
    }

    fn focus(date: &str, hour: u32) -> JsonValue {
        json!({
            "startedAt": format!("{date}T{hour:02}:00:00.000Z"),
            "endedAt": format!("{date}T{hour:02}:25:00.000Z"),
            "type": "focus",
            "completed": true
        })
    }

    #[test]
    fn shares_history_symmetry_empty_and_two_root_merged() {
        let root = doc_from_json(empty_state());
        let mut a = root.clone();
        run_tx(&mut a, "a", |tx| {
            let l = ensure_root_list(tx, "habits")?;
            insert_json_elem(tx, &l, 0, &habit("h-a", "A"), EntityKind::Habit, 0)
        })
        .unwrap();
        let mut b = root.clone();
        run_tx(&mut b, "b", |tx| {
            let l = ensure_root_list(tx, "habits")?;
            insert_json_elem(tx, &l, 0, &habit("h-b", "B"), EntityKind::Habit, 0)
        })
        .unwrap();

        assert!(shares_history(&a, &b));
        assert!(shares_history(&b, &a));
        assert!(shares_history(&root, &a));
        assert!(shares_history(&a, &root));

        let foreign = doc_from_json(empty_state());
        assert!(!shares_history(&a, &foreign));
        assert!(!shares_history(&foreign, &a));

        // Empty doc is vacuously shared
        let empty = Automerge::new();
        assert!(shares_history(&root, &empty));
        assert!(shares_history(&empty, &root));

        // Two-root doc (once absorbed an unrelated doc) still shares history with descendant of other root
        let mut absorbed = foreign.clone();
        absorbed.merge(&mut a.clone()).unwrap();
        assert!(shares_history(&absorbed, &b));
        assert!(shares_history(&b, &absorbed));
    }

    #[test]
    fn fold_keeps_both_sides_adopts_cycles_and_remaps_goals_and_reviews() {
        let mut r_state = empty_state();
        r_state["cycles"] = json!([cycle("c-remote", 0, 2031)]);
        r_state["objectives"] = json!([objective("o-remote", "c-remote")]);
        r_state["habits"] = json!([habit("h-1", "Remote name"), habit("h-remote", "R")]);
        r_state["settings"] = json!({ "focusDuration": 33 });
        r_state["walkthroughState"] = json!("dismissed");

        let mut l_state = empty_state();
        l_state["cycles"] = json!([cycle("c-local", 0, 2031), cycle("c-feb", 1, 2031)]);
        l_state["objectives"] = json!([objective("o-local", "c-local"), objective("o-feb", "c-feb")]);
        l_state["reviews"] = json!([{ "id": "r-local", "cycleId": "c-local", "weekStartDate": "2031-01-06", "completedAt": AT, "entries": [] }]);
        l_state["habits"] = json!([habit("h-1", "Local name"), habit("h-local", "L")]);
        l_state["settings"] = json!({ "focusDuration": 50 });
        l_state["walkthroughState"] = json!("not_seen");
        l_state["timerState"] = json!({ "sessionType": "focus", "timeLeft": 100 });
        l_state["futureKey"] = json!([{ "id": "fk-1" }]);

        let remote = doc_from_json(r_state);
        let local = doc_from_json(l_state);
        let folded = fold_local_into_remote(&local, &remote).unwrap();

        assert!(shares_history(&folded, &remote));
        let out = plain(&folded);
        assert_eq!(ids(&out["cycles"]), vec!["c-remote", "c-feb"]);
        assert_eq!(out["objectives"][1]["cycleId"], "c-remote");
        assert_eq!(out["objectives"][2]["cycleId"], "c-feb");
        assert_eq!(out["reviews"][0]["cycleId"], "c-remote");
        assert_eq!(ids(&out["habits"]), vec!["h-1", "h-remote", "h-local"]);
        assert_eq!(out["habits"][0]["name"], "Remote name");
        assert_eq!(out["settings"]["focusDuration"], 33);
        assert_eq!(out["walkthroughState"], "dismissed");
        assert_eq!(out["timerState"]["timeLeft"], 100);
        assert_eq!(ids(&out["futureKey"]), vec!["fk-1"]);

        // Idempotent fold
        let twice = fold_local_into_remote(&local, &folded).unwrap();
        assert_eq!(plain(&twice), out);
    }

    #[test]
    fn fold_reviews_finished_replaces_draft_and_frees_replaced_id() {
        let mut r_state = empty_state();
        r_state["reviews"] = json!([
            { "id": "r1", "cycleId": "c1", "weekStartDate": "2031-01-06", "entries": [] }
        ]);
        let mut l_state = empty_state();
        l_state["reviews"] = json!([
            { "id": "r-done", "cycleId": "c1", "weekStartDate": "2031-01-06", "completedAt": AT, "entries": [] },
            { "id": "r1", "cycleId": "c1", "weekStartDate": "2031-01-13", "completedAt": AT, "entries": [] }
        ]);
        let folded = fold_local_into_remote(&doc_from_json(l_state), &doc_from_json(r_state)).unwrap();
        let out = plain(&folded);
        assert_eq!(ids(&out["reviews"]), vec!["r-done", "r1"]);
        assert_eq!(out["reviews"][0]["weekStartDate"], "2031-01-06");
        assert_eq!(out["reviews"][1]["weekStartDate"], "2031-01-13");
    }

    #[test]
    fn fold_history_unites_sessions_and_handles_dart_microsecond_iso() {
        let day = "2031-01-10";
        let mut r_state = empty_state();
        r_state["history"] = json!([{
            "date": day,
            "completedPomodoros": 2,
            "totalFocusMinutes": 50,
            "tasksCompleted": 1,
            "sessions": [focus(day, 8), focus(day, 9)]
        }]);
        let mut l_state = empty_state();
        l_state["history"] = json!([{
            "date": day,
            "completedPomodoros": 2,
            "totalFocusMinutes": 50,
            "tasksCompleted": 3,
            "sessions": [
                focus(day, 9),
                {
                    "startedAt": "2031-01-10T14:00:00.123456",
                    "endedAt": "2031-01-10T14:40:00.123456",
                    "type": "focus",
                    "completed": true
                },
                {
                    "startedAt": "2031-01-10T15:00:00.000Z",
                    "endedAt": "2031-01-10T15:05:00.000Z",
                    "type": "shortBreak",
                    "completed": true
                }
            ]
        }]);
        let folded = fold_local_into_remote(&doc_from_json(l_state), &doc_from_json(r_state)).unwrap();
        let rec = &plain(&folded)["history"][0];
        assert_eq!(rec["sessions"].as_array().unwrap().len(), 4);
        assert_eq!(rec["completedPomodoros"], 3);
        assert_eq!(rec["totalFocusMinutes"], 90);
        assert_eq!(rec["tasksCompleted"], 3);
    }

    #[test]
    fn fold_fails_closed_on_unrepresentable_scalar_values() {
        let remote = doc_from_json(empty_state());
        let mut local = doc_from_json(empty_state());
        run_tx(&mut local, "add huge int", |tx| {
            tx.put(ROOT, "huge", i64::MAX).map_err(|e| e.to_string())
        })
        .unwrap();
        let res = fold_local_into_remote(&local, &remote);
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("FOREIGN_MERGE_UNREPRESENTABLE"));
    }

    #[test]
    fn fold_reads_legacy_scalar_strings_and_canonicalizes_float_ints() {
        // Simulate legacy mobile remote using ScalarValue::Str and F64(1.0)
        let mut remote = Automerge::new();
        run_tx(&mut remote, "legacy remote", |tx| {
            let h_list = tx.put_object(ROOT, "habits", ObjType::List).map_err(|e| e.to_string())?;
            let h0 = tx.insert_object(&h_list, 0, ObjType::Map).map_err(|e| e.to_string())?;
            tx.put(&h0, "id", "h-1").map_err(|e| e.to_string())?;
            tx.put(&h0, "name", "Legacy Scalar").map_err(|e| e.to_string())?;
            let h1 = tx.insert_object(&h_list, 1, ObjType::Map).map_err(|e| e.to_string())?;
            tx.put(&h1, "name", "No ID").map_err(|e| e.to_string())?;
            tx.put(&h1, "count", 1.0_f64).map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();

        let mut l_state = empty_state();
        l_state["habits"] = json!([
            { "id": "h-1", "name": "Local Override" },
            { "name": "No ID", "count": 1 }
        ]);
        let folded = fold_local_into_remote(&doc_from_json(l_state), &remote).unwrap();
        let habits = plain(&folded)["habits"].as_array().unwrap().clone();
        assert_eq!(habits.len(), 2, "must dedup scalar-str id and 1.0-vs-1 contentKey");
        assert_eq!(habits[0]["name"], "Legacy Scalar");
    }

    #[test]
    fn reconcile_root_collection_conflicts_preserves_concurrent_root_lists_without_resurrection() {
        use crate::mutations_tasks::{append_task, delete_task_in_place};

        // Shared base doc has settings only (no `tasks` key yet).
        let mut base = Automerge::new();
        run_tx(&mut base, "Base", |tx| {
            put_json_field(
                tx,
                &ROOT,
                "settings",
                &json!({"focusDuration": 25}),
                EntityKind::Root,
                0,
            )
        })
        .unwrap();
        let base_bytes = base.save();

        // Both devices concurrently create `tasks` for the first time.
        let mut local = Automerge::load(&base_bytes).unwrap();
        append_task(
            &mut local,
            &json!({
                "id": "t-a",
                "title": "A",
                "estimatedPomodoros": 1,
                "completedPomodoros": 0,
                "isCompleted": false
            })
            .to_string(),
        )
        .unwrap();

        let mut remote = Automerge::load(&base_bytes).unwrap();
        append_task(
            &mut remote,
            &json!({
                "id": "t-b",
                "title": "B",
                "estimatedPomodoros": 2,
                "completedPomodoros": 0,
                "isCompleted": false
            })
            .to_string(),
        )
        .unwrap();

        local.merge(&mut remote).unwrap();
        assert_eq!(local.get_all(ROOT, "tasks").unwrap().len(), 2);

        reconcile_root_collection_conflicts(&mut local).unwrap();
        assert_eq!(local.get_all(ROOT, "tasks").unwrap().len(), 1);
        let out = read_map_to_json(&local, &ROOT).unwrap();
        let ids: HashSet<&str> = out["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["id"].as_str())
            .collect();
        assert!(ids.contains("t-a") && ids.contains("t-b"));

        // Deleting t-b afterwards must NOT resurrect it if reconciled again.
        delete_task_in_place(&mut local, "t-b", false).unwrap();
        reconcile_root_collection_conflicts(&mut local).unwrap();
        let after_del = read_map_to_json(&local, &ROOT).unwrap();
        assert_eq!(after_del["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(after_del["tasks"][0]["id"], "t-a");
    }

    #[test]
    fn reconcile_cycles_conflict_remaps_non_conflicting_objectives_and_fails_closed_on_bytes() {
        use crate::mutations_okr::{create_objective_in_place, ensure_cycle_for_month};

        // Base already has `objectives: []` (non-conflicting) but no `cycles`.
        let mut base = Automerge::new();
        run_tx(&mut base, "Base", |tx| {
            put_json_field(tx, &ROOT, "objectives", &json!([]), EntityKind::Root, 0)
        })
        .unwrap();
        let base_bytes = base.save();

        let mut dev_a = Automerge::load(&base_bytes).unwrap();
        ensure_cycle_for_month(&mut dev_a, 7, 2026, Some("cyc-a"), AT).unwrap();
        create_objective_in_place(
            &mut dev_a,
            &json!({"id": "obj-a", "cycleId": "cyc-a", "title": "Goal A"}).to_string(),
            AT,
            true,
        )
        .unwrap();

        let mut dev_b = Automerge::load(&base_bytes).unwrap();
        ensure_cycle_for_month(&mut dev_b, 7, 2026, Some("cyc-b"), AT).unwrap();
        create_objective_in_place(
            &mut dev_b,
            &json!({"id": "obj-b", "cycleId": "cyc-b", "title": "Goal B"}).to_string(),
            AT,
            true,
        )
        .unwrap();

        dev_a.merge(&mut dev_b).unwrap();
        assert_eq!(dev_a.get_all(ROOT, "cycles").unwrap().len(), 2);
        assert_eq!(dev_a.get_all(ROOT, "objectives").unwrap().len(), 1);

        reconcile_root_collection_conflicts(&mut dev_a).unwrap();
        let out = read_map_to_json(&dev_a, &ROOT).unwrap();
        let cycles = out["cycles"].as_array().unwrap();
        assert_eq!(cycles.len(), 1, "twin month cycles must collapse into 1");
        let surviving_cid = cycles[0]["id"].as_str().unwrap();
        for obj in out["objectives"].as_array().unwrap() {
            assert_eq!(
                obj["cycleId"].as_str().unwrap(),
                surviving_cid,
                "every objective (even in non-conflicting list) must point to surviving cycle"
            );
        }

        // Fail-closed: conflicting losing branch with ScalarValue::Bytes must error, not drop.
        let mut b1 = Automerge::load(&base_bytes).unwrap();
        run_tx(&mut b1, "b1", |tx| {
            let l = tx.put_object(ROOT, "tasks", ObjType::List).map_err(|e| e.to_string())?;
            tx.insert(&l, 0, ScalarValue::Bytes(vec![1, 2, 3])).map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();
        let mut b2 = Automerge::load(&base_bytes).unwrap();
        run_tx(&mut b2, "b2", |tx| {
            put_json_field(tx, &ROOT, "tasks", &json!([]), EntityKind::Root, 0)
        })
        .unwrap();
        b2.merge(&mut b1).unwrap();
        let res = reconcile_root_collection_conflicts(&mut b2);
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("FOREIGN_MERGE_UNREPRESENTABLE"));
    }

    #[test]
    fn fold_parity_proto_keys_unsafe_keys_twins_tiebreakers_blank_ids_and_large_order() {
        // 1. JS Object.prototype keys (`toString`), unsafe keys (`constructor`/`prototype`),
        //    null remote value counting as absent, blank IDs told apart by contentKey,
        //    local twin cycles (both kept when remote has none), and >500-item order.
        let mut r_state = empty_state();
        r_state["toString"] = json!([{"id": "r-ts"}]);
        r_state["futureNull"] = JsonValue::Null;
        r_state["cycles"] = json!([
            { "id": "c-b", "month": 3, "year": 2026, "createdAt": "2026-04-02T00:00:00Z" },
            { "id": "c-a", "month": 3, "year": 2026, "createdAt": "2026-04-01T00:00:00Z" },
            { "id": "c-c", "month": 3, "year": 2026, "createdAt": "2026-04-05T00:00:00Z" },
        ]);
        r_state["objectives"] = json!([
            { "id": "o-remote", "cycleId": "c-c", "title": "Goal on newest twin" }
        ]);
        r_state["history"] = json!([
            // Remote day missing `sessions` list altogether
            { "date": "2026-08-01", "completedPomodoros": 1, "totalFocusMinutes": 25, "tasksCompleted": 0 }
        ]);
        r_state["reviews"] = json!([
            { "id": "rev-draft-r", "weekStartDate": "2026-08-03", "entries": [] }
        ]);

        let mut big_tasks = Vec::with_capacity(520);
        for i in 0..520 {
            big_tasks.push(json!({ "id": format!("t-{i:04}"), "title": format!("Task {i}") }));
        }
        big_tasks.push(json!({ "id": "   ", "title": "Blank ID A" }));
        big_tasks.push(json!({ "id": "", "title": "Blank ID A" }));

        let mut l_state = empty_state();
        l_state["toString"] = json!([{"id": "l-ts"}]);
        l_state["constructor"] = json!("evil");
        l_state["prototype"] = json!("evil");
        l_state["futureNull"] = json!({"adopted": true});
        l_state["tasks"] = JsonValue::Array(big_tasks);
        l_state["cycles"] = json!([
            // Local twin cycles for a month remote lacks -> both kept!
            { "id": "l-twin-1", "month": 10, "year": 2026, "createdAt": AT },
            { "id": "l-twin-2", "month": 10, "year": 2026, "createdAt": AT },
            // Local cycle for month 3 -> adopted by `c-c` (the twin with goals, even though newer!)
            { "id": "l-apr", "month": 3, "year": 2026, "createdAt": AT },
        ]);
        l_state["objectives"] = json!([
            { "id": "o-local", "cycleId": "l-apr", "title": "Local Apr Goal" }
        ]);
        l_state["history"] = json!([
            // Duplicate local day records united onto remote day missing `sessions`
            {
                "date": "2026-08-01",
                "completedPomodoros": 1,
                "totalFocusMinutes": 25,
                "tasksCompleted": 1,
                "sessions": [{
                    "startedAt": "2026-08-01T09:00:00Z",
                    "endedAt": "2026-08-01T09:25:00Z",
                    "type": "focus",
                    "completed": true
                }]
            },
            {
                "date": "2026-08-01",
                "completedPomodoros": 1,
                "totalFocusMinutes": 30,
                "tasksCompleted": 2,
                "sessions": [{
                    "startedAt": "2026-08-01T10:00:00Z",
                    "endedAt": "2026-08-01T10:30:00Z",
                    "type": "focus",
                    "completed": true
                }]
            }
        ]);
        l_state["reviews"] = json!([
            // Draft-vs-draft on same week keeps remote draft
            { "id": "rev-draft-l", "weekStartDate": "2026-08-03", "entries": [] }
        ]);

        let local_doc = doc_from_json(l_state);
        let remote_doc = doc_from_json(r_state);
        let folded = fold_local_into_remote(&local_doc, &remote_doc).unwrap();
        let out = plain(&folded);

        // Prototype-named list key keeps remote list untouched without throwing
        assert_eq!(out["toString"], json!([{"id": "r-ts"}]));
        assert!(out.get("constructor").is_none());
        assert!(out.get("prototype").is_none());
        // Null remote value counted as absent
        assert_eq!(out["futureNull"], json!({"adopted": true}));
        // >500 tasks preserved in exact order + distinct blank-ID items kept
        let tasks = out["tasks"].as_array().unwrap();
        assert_eq!(tasks.len(), 522);
        assert_eq!(tasks[0]["id"], "t-0000");
        assert_eq!(tasks[519]["id"], "t-0519");
        // Twin local cycles both kept when remote lacked month 10
        let cyc_ids: HashSet<&str> = out["cycles"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["id"].as_str())
            .collect();
        assert!(cyc_ids.contains("l-twin-1") && cyc_ids.contains("l-twin-2"));
        assert!(!cyc_ids.contains("l-apr"));
        // Goal remapped to `c-c` (the remote twin that had goals)
        let o_local = out["objectives"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["id"] == "o-local")
            .unwrap();
        assert_eq!(o_local["cycleId"], "c-c");
        // History day missing remote `sessions` received both local sessions & summed totals
        let day = &out["history"][0];
        assert_eq!(day["sessions"].as_array().unwrap().len(), 2);
        assert_eq!(day["completedPomodoros"], 3);
        assert_eq!(day["totalFocusMinutes"], 80);
        assert_eq!(day["tasksCompleted"], 2);
        // Draft vs draft keeps remote draft
        assert_eq!(out["reviews"].as_array().unwrap().len(), 1);
        assert_eq!(out["reviews"][0]["id"], "rev-draft-r");

        // Idempotence: folding the same local doc again adds nothing.
        let folded_again = fold_local_into_remote(&local_doc, &folded).unwrap();
        assert_eq!(plain(&folded_again), out);
    }
}
