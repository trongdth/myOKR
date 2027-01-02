//! Rule-6 foreign-history merge protection (`shares_history` and fail-closed
//! `fold_local_into_remote`), ported 1-for-1 from Desktop `src/lib/foreign-merge.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};

use automerge::transaction::Transactable;
use automerge::{Automerge, ChangeHash, ObjId, ObjType, ReadDoc, ScalarValue, Value as AmValue, ROOT};
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::doc_codec::{
    append_json_elems, canonical_json_number_from_f64, cycle_beats, ensure_root_list, err,
    get_root_list, is_unsafe_key, json_as_i64, put_json_field, put_text_lww, read_plain_str,
    replace_json_elem, run_tx, EntityKind, MAX_DEPTH, MAX_SAFE_INT,
};
use crate::legacy_ids::backfill_json;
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
            let mut arr = Vec::new();
            for item in doc.list_range(id, ..) {
                let child_id = item.id();
                arr.push(read_val_strict(doc, item.value.into_value(), child_id, depth + 1)?);
            }
            Ok(JsonValue::Array(arr))
        }
        ObjType::Map | ObjType::Table => {
            let mut map = JsonMap::new();
            for item in doc.map_range(id, ..) {
                let child_id = item.id();
                let key = item.key.into_owned();
                map.insert(
                    key,
                    read_val_strict(doc, item.value.into_value(), child_id, depth + 1)?,
                );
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
    _elem_kind: EntityKind,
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

    append_json_elems(tx, &list_id, &fresh)?;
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

    append_json_elems(tx, &list_id, &fresh)?;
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

    append_json_elems(tx, &list_id, &fresh)?;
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
    // Lazily populated once via `list_range` on the first shared day that mutates,
    // avoiding O(N^2) random `tx.get(&list_id, at)` lookups when many days change.
    let mut cached_objs: Option<Vec<Option<ObjId>>> = None;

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
            unite_day(tx, Some((&list_id, at)), &mut cached_objs, &mut view_list[at], rec)?;
        } else if let Some(&earlier) = fresh_by_date.get(date) {
            unite_day(tx, None, &mut cached_objs, &mut fresh[earlier], rec)?;
        } else {
            fresh_by_date.insert(date.to_owned(), fresh.len());
            fresh.push(rec.clone());
        }
    }

    append_json_elems(tx, &list_id, &fresh)?;
    view_list.extend(fresh);
    Ok(())
}

fn unite_day(
    tx: &mut automerge::transaction::Transaction<'_>,
    draft_day_slot: Option<(&ObjId, usize)>,
    cached_objs: &mut Option<Vec<Option<ObjId>>>,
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

    let next_pomos = (num_f64(day_obj.get("completedPomodoros")) + focus_added as f64)
        .max(num_f64(rec_obj.get("completedPomodoros")));
    let next_mins = (num_f64(day_obj.get("totalFocusMinutes")) + minutes_added as f64)
        .max(num_f64(rec_obj.get("totalFocusMinutes")));
    let next_tasks =
        num_f64(day_obj.get("tasksCompleted")).max(num_f64(rec_obj.get("tasksCompleted")));

    let numbers_changed = (next_pomos - num_f64(day_obj.get("completedPomodoros"))).abs() != 0.0
        || (next_mins - num_f64(day_obj.get("totalFocusMinutes"))).abs() != 0.0
        || (next_tasks - num_f64(day_obj.get("tasksCompleted"))).abs() != 0.0;

    // Fast path: skip resolving the Automerge day ObjId when nothing changed!
    if fresh_sessions.is_empty() && !numbers_changed {
        return Ok(());
    }

    let draft_day_id = match draft_day_slot {
        Some((list_id, at)) => {
            let objs = cached_objs.get_or_insert_with(|| {
                tx.list_range(list_id, ..)
                    .map(|item| {
                        let id = item.id();
                        matches!(item.value.into_value(), AmValue::Object(ObjType::Map))
                            .then_some(id)
                    })
                    .collect()
            });
            objs.get(at).and_then(|opt| opt.clone())
        }
        None => None,
    };

    if !fresh_sessions.is_empty() {
        let needs_list = !day_obj.get("sessions").map(|v| v.is_array()).unwrap_or(false);
        if needs_list {
            day_obj.insert("sessions".to_owned(), JsonValue::Array(Vec::new()));
        }
        if let Some(ref draft_id) = draft_day_id {
            let sessions_id = match tx.get(draft_id, "sessions") {
                Ok(Some((AmValue::Object(ObjType::List), id))) if !needs_list => id,
                _ => tx
                    .put_object(draft_id, "sessions", ObjType::List)
                    .map_err(|e| err("WRITE_ERROR", e))?,
            };
            append_json_elems(tx, &sessions_id, &fresh_sessions)?;
        }
        if let Some(JsonValue::Array(day_sessions)) = day_obj.get_mut("sessions") {
            day_sessions.extend(fresh_sessions);
        }
    }

    set_day_number(tx, draft_day_id.as_ref(), day_obj, "completedPomodoros", next_pomos)?;
    set_day_number(tx, draft_day_id.as_ref(), day_obj, "totalFocusMinutes", next_mins)?;
    set_day_number(tx, draft_day_id.as_ref(), day_obj, "tasksCompleted", next_tasks)?;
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
    // MUST use `fork()` (fresh random ActorId), NEVER `clone()`! `clone()` keeps
    // remote's ActorId, causing `DuplicateSeqNumber` on the next merge if remote
    // makes concurrent edits on the other device.
    let mut target = remote.fork();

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

    // A legacy record may have its id on one branch only. Give both the id, so
    // the two copies are matched instead of kept twice.
    if let Some(tasks) = view.get_mut("tasks") {
        backfill_json(tasks)?;
    }
    for loser in losing_snapshots.get_mut("tasks").into_iter().flatten() {
        backfill_json(loser)?;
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
    use crate::doc_codec::{insert_json_elem, read_map_to_json};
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

    // ===== Complete 1-to-1 port of Desktop `tests/first-sync-fold.spec.ts` (54 cases) =====

    fn doc_with_actor(actor_byte: u8, init: JsonValue) -> Automerge {
        let mut doc = Automerge::new().with_actor(automerge::ActorId::from(vec![actor_byte; 16]));
        run_tx(&mut doc, "init", |tx| {
            if let JsonValue::Object(map) = &init {
                crate::doc_codec::init_root_from_json(tx, map)?;
            }
            Ok(())
        })
        .unwrap();
        doc
    }

    fn remote_doc(init: JsonValue) -> Automerge {
        doc_with_actor(0x00, init)
    }

    fn local_doc(init: JsonValue) -> Automerge {
        doc_with_actor(0xff, init)
    }

    fn push_item(doc: &mut Automerge, key: &str, item: JsonValue, kind: EntityKind) {
        run_tx(doc, "push", |tx| {
            let l = ensure_root_list(tx, key)?;
            let at = tx.length(&l);
            insert_json_elem(tx, &l, at, &item, kind, 0)
        })
        .unwrap();
    }

    fn task_item(id: &str) -> JsonValue {
        json!({
            "id": id,
            "title": id,
            "estimatedPomodoros": 1,
            "completedPomodoros": 0,
            "isCompleted": false,
            "category": "do",
            "createdAt": AT,
            "todos": [],
            "comments": []
        })
    }

    fn review_item(id: &str, week: &str, completed: bool, cycle_id: &str) -> JsonValue {
        let mut m = json!({
            "id": id,
            "cycleId": cycle_id,
            "weekStartDate": week,
            "weekEndDate": week,
            "entries": [],
            "prompts": []
        });
        if completed {
            m["completedAt"] = json!(AT);
        }
        m
    }

    fn fold(local: &Automerge, remote: &Automerge) -> Automerge {
        fold_local_into_remote(local, remote).unwrap()
    }

    // --- sharesHistory (Cases 1–6) ---

    #[test]
    fn parity_01_shares_history_concurrent_edits_on_common_ancestor() {
        let root = doc_with_actor(0x11, empty_state());
        let mut a = root.fork();
        push_item(&mut a, "habits", habit("a", "a"), EntityKind::Habit);
        let mut b = root.fork();
        push_item(&mut b, "habits", habit("b", "b"), EntityKind::Habit);
        assert!(shares_history(&a, &b));
        assert!(shares_history(&b, &a));
    }

    #[test]
    fn parity_02_shares_history_one_side_ahead_of_the_other() {
        let root = doc_with_actor(0x11, empty_state());
        let mut ahead = root.fork();
        push_item(&mut ahead, "habits", habit("a", "a"), EntityKind::Habit);
        assert!(shares_history(&root, &ahead));
        assert!(shares_history(&ahead, &root));
    }

    #[test]
    fn parity_03_shares_history_docs_built_separately_share_none_even_with_identical_content() {
        assert!(!shares_history(&remote_doc(empty_state()), &local_doc(empty_state())));
    }

    #[test]
    fn parity_04_shares_history_doc_that_absorbed_unrelated_doc_shares_with_descendant() {
        let mut other = remote_doc(empty_state());
        push_item(&mut other, "habits", habit("h-other", "h-other"), EntityKind::Habit);
        let mut mine = local_doc(empty_state());
        mine.merge(&mut other.fork()).unwrap();
        let mut remote = other.fork();
        push_item(&mut remote, "habits", habit("h-later", "h-later"), EntityKind::Habit);
        assert!(shares_history(&mine, &remote));
        assert!(shares_history(&remote, &mine));

        let mut mine_other_way = other.fork();
        mine_other_way.merge(&mut local_doc(empty_state())).unwrap();
        assert!(shares_history(&mine_other_way, &remote));
    }

    #[test]
    fn parity_05_shares_history_does_not_depend_on_which_doc_is_larger() {
        let mut big = remote_doc(empty_state());
        for i in 0..40 {
            push_item(&mut big, "habits", habit(&format!("h-{i}"), &format!("h-{i}")), EntityKind::Habit);
        }
        let small = local_doc(empty_state());
        assert!(!shares_history(&big, &small));
        assert!(!shares_history(&small, &big));

        let mut bigger = small.fork();
        push_item(&mut bigger, "habits", habit("h-new", "h-new"), EntityKind::Habit);
        for i in 0..40 {
            push_item(&mut bigger, "habits", habit(&format!("g-{i}"), &format!("g-{i}")), EntityKind::Habit);
        }
        let mut concurrent = small.fork();
        push_item(&mut concurrent, "habits", habit("h-side", "h-side"), EntityKind::Habit);
        assert!(shares_history(&bigger, &concurrent));
        assert!(shares_history(&concurrent, &bigger));
    }

    #[test]
    fn parity_06_shares_history_empty_doc_does_not_count_as_foreign() {
        let root = doc_with_actor(0x11, empty_state());
        let empty = Automerge::new();
        assert!(shares_history(&root, &empty));
        assert!(shares_history(&empty, &root));
    }

    // --- Core foldLocalIntoRemote (Cases 7–22) ---

    #[test]
    fn parity_07_keeps_every_item_from_both_sides_in_place_whichever_would_win_plain_merge() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "habits", habit("h-remote", "h-remote"), EntityKind::Habit);
        push_item(&mut remote, "tasks", task_item("t-remote"), EntityKind::Task);
        push_item(&mut remote, "cycles", cycle("c-remote", 0, 2031), EntityKind::Cycle);
        push_item(&mut remote, "objectives", objective("o-remote", "c-remote"), EntityKind::Objective);
        push_item(&mut remote, "keyResults", json!({"id": "kr-remote", "objectiveId": "o-remote", "title": "kr"}), EntityKind::KeyResult);
        push_item(&mut remote, "reviews", json!({"id": "r-remote", "cycleId": "c-remote", "weekStartDate": "2031-01-06", "entries": []}), EntityKind::Review);

        let mut local = local_doc(empty_state());
        push_item(&mut local, "habits", habit("h-local", "h-local"), EntityKind::Habit);
        push_item(&mut local, "tasks", task_item("t-local"), EntityKind::Task);
        push_item(&mut local, "cycles", cycle("c-local", 5, 2031), EntityKind::Cycle);
        push_item(&mut local, "objectives", objective("o-local", "c-local"), EntityKind::Objective);
        push_item(&mut local, "keyResults", json!({"id": "kr-local", "objectiveId": "o-local", "title": "kr"}), EntityKind::KeyResult);
        push_item(&mut local, "reviews", json!({"id": "r-local", "cycleId": "c-local", "weekStartDate": "2031-06-02", "entries": []}), EntityKind::Review);

        // Plain merge loses remote list because local actor (0xff..) wins root LWW conflict.
        let mut plain_merged = local.clone();
        plain_merged.merge(&mut remote.clone()).unwrap();
        assert_eq!(ids(&plain(&plain_merged)["habits"]), vec!["h-local"]);

        let out = plain(&fold(&local, &remote));
        assert_eq!(ids(&out["habits"]), vec!["h-remote", "h-local"]);
        assert_eq!(ids(&out["tasks"]), vec!["t-remote", "t-local"]);
        assert_eq!(ids(&out["cycles"]), vec!["c-remote", "c-local"]);
        assert_eq!(ids(&out["objectives"]), vec!["o-remote", "o-local"]);
        assert_eq!(ids(&out["keyResults"]), vec!["kr-remote", "kr-local"]);
        assert_eq!(ids(&out["reviews"]), vec!["r-remote", "r-local"]);
    }

    #[test]
    fn parity_08_item_on_both_sides_keeps_remote_version_and_is_not_duplicated() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "habits", habit("h-1", "Remote name"), EntityKind::Habit);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "habits", habit("h-1", "Local name"), EntityKind::Habit);
        let out = plain(&fold(&local, &remote));
        assert_eq!(out["habits"].as_array().unwrap().len(), 1);
        assert_eq!(out["habits"][0]["name"], "Remote name");
    }

    #[test]
    fn parity_09_remote_settings_and_walkthrough_state_win() {
        let mut r = empty_state();
        r["settings"] = json!({"focusDuration": 33});
        r["walkthroughState"] = json!("dismissed");
        let mut l = empty_state();
        l["settings"] = json!({"focusDuration": 50});
        l["walkthroughState"] = json!("not_seen");
        let out = plain(&fold(&local_doc(l), &remote_doc(r)));
        assert_eq!(out["settings"]["focusDuration"], 33);
        assert_eq!(out["walkthroughState"], "dismissed");
    }

    #[test]
    fn parity_10_timer_state_stays_the_local_one() {
        let timer = json!({
            "sessionType": "focus",
            "timeLeft": 100,
            "isRunning": false,
            "lastUpdated": AT,
            "activeTaskId": null,
            "completedPomos": 0,
            "sessionStartedAt": null
        });
        let r = empty_state();
        let mut l = empty_state();
        l["timerState"] = timer.clone();
        assert_eq!(plain(&fold(&local_doc(l), &remote_doc(r)))["timerState"], timer);
    }

    #[test]
    fn parity_11_key_remote_lacks_is_created_or_copied_from_local() {
        let remote = remote_doc(json!({ "tasks": [task_item("t-remote")] }));
        let mut l = empty_state();
        l["settings"] = json!({"focusDuration": 50});
        let mut local = local_doc(l);
        push_item(&mut local, "habits", habit("h-local", "h-local"), EntityKind::Habit);
        let out = plain(&fold(&local, &remote));
        assert_eq!(ids(&out["tasks"]), vec!["t-remote"]);
        assert_eq!(ids(&out["habits"]), vec!["h-local"]);
        assert_eq!(out["settings"]["focusDuration"], 50);
        assert_eq!(out["walkthroughState"], "not_seen");
    }

    #[test]
    fn parity_12_items_without_id_kept_once_told_apart_by_content() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "habits", json!({"name": "on both sides, no id"}), EntityKind::Habit);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "habits", json!({"name": "on both sides, no id"}), EntityKind::Habit);
        push_item(&mut local, "habits", json!({"name": "only local, no id"}), EntityKind::Habit);
        push_item(&mut local, "habits", habit("h-ok", "h-ok"), EntityKind::Habit);

        let once = fold(&local, &remote);
        let once_plain = plain(&once);
        let names: Vec<&str> = once_plain["habits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["on both sides, no id", "only local, no id", "h-ok"]);
        assert_eq!(plain(&fold(&local, &once))["habits"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn parity_13_unknown_root_key_is_folded_too() {
        let mut r = empty_state();
        r["projects"] = json!([{"id": "p-remote"}]);
        r["tags"] = json!(["a"]);
        r["prefs"] = json!({"theme": "light"});
        let mut l = empty_state();
        l["projects"] = json!([{"id": "p-local"}, {"id": "p-remote"}]);
        l["tags"] = json!(["a", "b"]);
        l["prefs"] = json!({"theme": "dark"});
        l["flags"] = json!({"beta": true});

        let out = plain(&fold(&local_doc(l), &remote_doc(r)));
        assert_eq!(ids(&out["projects"]), vec!["p-remote", "p-local"]);
        assert_eq!(out["tags"], json!(["a", "b"]));
        assert_eq!(out["prefs"], json!({"theme": "light"}));
        assert_eq!(out["flags"], json!({"beta": true}));
    }

    #[test]
    fn parity_14_more_items_than_one_chunk_are_all_pushed_in_order() {
        let mut remote = remote_doc(empty_state());
        for id in ["t-remote-1", "t-remote-2", "t-remote-3"] {
            push_item(&mut remote, "tasks", task_item(id), EntityKind::Task);
        }
        let mut l = empty_state();
        l["tasks"] = JsonValue::Array((0..1203).map(|i| task_item(&format!("t-local-{i}"))).collect());
        let local = local_doc(l);
        let out = plain(&fold(&local, &remote));
        let all_ids = ids(&out["tasks"]);
        assert_eq!(all_ids.len(), 1206);
        assert_eq!(&all_ids[0..3], &["t-remote-1", "t-remote-2", "t-remote-3"]);
        let expected_tail: Vec<String> = (0..1203).map(|i| format!("t-local-{i}")).collect();
        assert_eq!(&all_ids[3..], expected_tail.as_slice());
    }

    #[test]
    fn parity_15_items_told_apart_by_content_do_not_depend_on_key_order() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "habits", json!({"name": "Read", "createdAt": "T"}), EntityKind::Habit);
        let remote_reloaded = Automerge::load(&remote.save()).unwrap();

        let mut local = local_doc(empty_state());
        push_item(&mut local, "habits", json!({"name": "Read"}), EntityKind::Habit);
        run_tx(&mut local, "add createdAt later", |tx| {
            let l = get_root_list(tx, "habits").unwrap();
            let (_, h0) = tx.get(&l, 0).unwrap().unwrap();
            put_text_lww(tx, &h0, "createdAt", "T")
        })
        .unwrap();

        assert_eq!(plain(&fold(&local, &remote_reloaded))["habits"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn parity_16_null_remote_value_counts_as_absent_and_proto_named_key_is_a_key() {
        let mut r = empty_state();
        r["projects"] = JsonValue::Null;
        let mut l = empty_state();
        l["projects"] = json!([{"id": "p-local"}]);
        l["toString"] = json!([{"id": "x-local"}]);

        let out = plain(&fold(&local_doc(l), &remote_doc(r)));
        assert_eq!(ids(&out["projects"]), vec!["p-local"]);
        assert_eq!(ids(&out["toString"]), vec!["x-local"]);
    }

    #[test]
    fn parity_17_list_under_proto_named_key_on_both_sides_keeps_remote_list_without_throwing() {
        let mut r = empty_state();
        r["toString"] = json!([{"id": "a"}]);
        let mut l = empty_state();
        l["toString"] = json!([{"id": "b"}]);
        l["habits"] = json!([habit("h-local", "h-local")]);

        let out = plain(&fold(&local_doc(l), &remote_doc(r)));
        assert_eq!(ids(&out["toString"]), vec!["a"]);
        assert_eq!(ids(&out["habits"]), vec!["h-local"]);
    }

    #[test]
    fn parity_18_local_doc_holding_legacy_scalar_strings_is_read_as_plain_values() {
        let mut local = local_doc(empty_state());
        run_tx(&mut local, "scalar habit", |tx| {
            let l = ensure_root_list(tx, "habits")?;
            let h = tx.insert_object(&l, 0, ObjType::Map).map_err(|e| e.to_string())?;
            tx.put(&h, "id", "h-1").map_err(|e| e.to_string())?;
            tx.put(&h, "name", "Read").map_err(|e| e.to_string())?;
            tx.put(&h, "status", "in_progress").map_err(|e| e.to_string())?;
            tx.put_object(&h, "ticks", ObjType::List).map_err(|e| e.to_string())?;
            tx.put(&h, "createdAt", AT).map_err(|e| e.to_string())?;
            tx.put(&h, "updatedAt", AT).map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "habits", habit("h-1", "Remote name"), EntityKind::Habit);

        let out = plain(&fold(&local, &remote));
        assert_eq!(out["habits"].as_array().unwrap().len(), 1);
        assert_eq!(out["habits"][0]["name"], "Remote name");
    }

    #[test]
    fn parity_19_unsafe_root_keys_constructor_prototype_do_not_stop_the_rest() {
        let mut l = empty_state();
        l["prototype"] = json!([{"id": "x"}]);
        l["constructor"] = json!([{"id": "y"}]);
        l["habits"] = json!([habit("h-local", "h-local")]);
        let out = plain(&fold(&local_doc(l), &remote_doc(empty_state())));
        assert_eq!(ids(&out["habits"]), vec!["h-local"]);
        assert!(out.get("prototype").is_none());
        assert!(out.get("constructor").is_none());
    }

    #[test]
    fn parity_20_fold_is_idempotent() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "habits", habit("h-remote", "h-remote"), EntityKind::Habit);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "habits", habit("h-local", "h-local"), EntityKind::Habit);
        push_item(&mut local, "tasks", task_item("t-local"), EntityKind::Task);
        let once = fold(&local, &remote);
        let twice = fold(&local, &once);
        assert_eq!(plain(&twice), plain(&once));
    }

    #[test]
    fn parity_21_result_shares_history_with_remote_so_later_plain_merge_keeps_both() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "habits", habit("h-1", "Read"), EntityKind::Habit);
        let local = local_doc(empty_state());
        let mut mine = fold(&local, &remote);
        assert!(shares_history(&mine, &remote));

        run_tx(&mut mine, "tick", |tx| {
            let l = get_root_list(tx, "habits").unwrap();
            let (_, h0) = tx.get(&l, 0).unwrap().unwrap();
            let (_, ticks) = tx.get(&h0, "ticks").unwrap().unwrap();
            insert_json_elem(tx, &ticks, 0, &json!("2031-01-05"), EntityKind::Habit, 0)
        })
        .unwrap();
        // `phone` continues editing on top of `remote` (same actor or forked) while
        // `mine` (the folded result) MUST have its own fresh ActorId so `mine.merge(&mut phone)`
        // never triggers `DuplicateSeqNumber`.
        let mut phone = remote.clone();
        run_tx(&mut phone, "rename", |tx| {
            let l = get_root_list(tx, "habits").unwrap();
            let (_, h0) = tx.get(&l, 0).unwrap().unwrap();
            put_text_lww(tx, &h0, "name", "Read 20 pages")
        })
        .unwrap();

        mine.merge(&mut phone).unwrap();
        let merged = plain(&mine);
        assert_eq!(merged["habits"][0]["name"], "Read 20 pages");
        assert_eq!(merged["habits"][0]["ticks"], json!(["2031-01-05"]));
    }

    #[test]
    fn parity_22_saves_as_one_loadable_snapshot() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "habits", habit("h-remote", "h-remote"), EntityKind::Habit);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "habits", habit("h-local", "h-local"), EntityKind::Habit);
        let bytes = fold(&local, &remote).save();
        let loaded = Automerge::load(&bytes).unwrap();
        assert_eq!(ids(&plain(&loaded)["habits"]), vec!["h-remote", "h-local"]);
    }

    // --- cycles (Cases 23–27) ---

    #[test]
    fn parity_23_local_cycle_for_remote_month_adopted_and_goals_reviews_remapped() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "cycles", cycle("c-remote", 0, 2031), EntityKind::Cycle);
        push_item(&mut remote, "objectives", objective("o-remote", "c-remote"), EntityKind::Objective);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "cycles", cycle("c-local", 0, 2031), EntityKind::Cycle);
        push_item(&mut local, "objectives", json!({"id": "o-local", "cycleId": "c-local", "title": "o-local", "order": 1, "createdAt": AT}), EntityKind::Objective);
        push_item(&mut local, "reviews", json!({"id": "r-local", "cycleId": "c-local", "weekStartDate": "2031-01-06", "entries": []}), EntityKind::Review);

        let out = plain(&fold(&local, &remote));
        assert_eq!(ids(&out["cycles"]), vec!["c-remote"]);
        let obj_pairs: Vec<(&str, &str)> = out["objectives"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| (o["id"].as_str().unwrap(), o["cycleId"].as_str().unwrap()))
            .collect();
        assert_eq!(obj_pairs, vec![("o-remote", "c-remote"), ("o-local", "c-remote")]);
        assert_eq!(out["reviews"][0]["cycleId"], "c-remote");
    }

    #[test]
    fn parity_24_local_cycle_for_another_month_kept_as_is() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "cycles", cycle("c-remote", 0, 2031), EntityKind::Cycle);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "cycles", cycle("c-local", 1, 2031), EntityKind::Cycle);
        push_item(&mut local, "objectives", objective("o-local", "c-local"), EntityKind::Objective);

        let out = plain(&fold(&local, &remote));
        assert_eq!(ids(&out["cycles"]), vec!["c-remote", "c-local"]);
        assert_eq!(out["objectives"][0]["cycleId"], "c-local");
    }

    #[test]
    fn parity_25_same_month_in_another_year_is_not_same_cycle() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "cycles", cycle("c-remote", 0, 2031), EntityKind::Cycle);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "cycles", cycle("c-local", 0, 2032), EntityKind::Cycle);
        assert_eq!(ids(&plain(&fold(&local, &remote))["cycles"]), vec!["c-remote", "c-local"]);
    }

    #[test]
    fn parity_26_twin_cycles_of_local_both_kept_when_remote_has_none_for_month() {
        let remote = remote_doc(empty_state());
        let mut local = local_doc(empty_state());
        let mut c1 = cycle("c-l1", 0, 2031);
        c1["createdAt"] = json!("2031-01-05T00:00:00.000Z");
        let mut c2 = cycle("c-l2", 0, 2031);
        c2["createdAt"] = json!("2031-01-03T00:00:00.000Z");
        push_item(&mut local, "cycles", c1, EntityKind::Cycle);
        push_item(&mut local, "cycles", c2, EntityKind::Cycle);
        push_item(&mut local, "objectives", objective("o-1", "c-l1"), EntityKind::Objective);
        push_item(&mut local, "objectives", objective("o-2", "c-l2"), EntityKind::Objective);

        let out = plain(&fold(&local, &remote));
        assert_eq!(ids(&out["cycles"]), vec!["c-l1", "c-l2"]);
        let obj_pairs: Vec<(&str, &str)> = out["objectives"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| (o["id"].as_str().unwrap(), o["cycleId"].as_str().unwrap()))
            .collect();
        assert_eq!(obj_pairs, vec![("o-1", "c-l1"), ("o-2", "c-l2")]);
    }

    #[test]
    fn parity_27_cycle_both_sides_already_have_same_id_not_duplicated_or_remapped() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "cycles", cycle("c-1", 0, 2031), EntityKind::Cycle);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "cycles", cycle("c-1", 0, 2031), EntityKind::Cycle);
        push_item(&mut local, "objectives", objective("o-local", "c-1"), EntityKind::Objective);

        let out = plain(&fold(&local, &remote));
        assert_eq!(ids(&out["cycles"]), vec!["c-1"]);
        assert_eq!(out["objectives"][0]["cycleId"], "c-1");
    }

    // --- history (Cases 28–36) ---

    #[test]
    fn parity_28_history_day_only_local_has_is_added() {
        let day = "2031-01-10";
        let remote = remote_doc(empty_state());
        let mut local = local_doc(empty_state());
        push_item(
            &mut local,
            "history",
            json!({
                "date": day,
                "completedPomodoros": 1,
                "totalFocusMinutes": 25,
                "tasksCompleted": 1,
                "sessions": [focus(day, 9)]
            }),
            EntityKind::History,
        );
        assert_eq!(plain(&fold(&local, &remote))["history"], plain(&local)["history"]);
    }

    #[test]
    fn parity_29_history_shared_day_unites_sessions_and_adds_totals() {
        let day = "2031-01-10";
        let mut remote = remote_doc(empty_state());
        push_item(
            &mut remote,
            "history",
            json!({
                "date": day,
                "completedPomodoros": 2,
                "totalFocusMinutes": 50,
                "tasksCompleted": 1,
                "sessions": [focus(day, 8), focus(day, 9)]
            }),
            EntityKind::History,
        );
        let mut brk = focus(day, 15);
        brk["type"] = json!("break");
        let mut local = local_doc(empty_state());
        push_item(
            &mut local,
            "history",
            json!({
                "date": day,
                "completedPomodoros": 2,
                "totalFocusMinutes": 50,
                "tasksCompleted": 3,
                "sessions": [focus(day, 9), focus(day, 14), brk]
            }),
            EntityKind::History,
        );
        let out = plain(&fold(&local, &remote));
        assert_eq!(out["history"].as_array().unwrap().len(), 1);
        let rec = &out["history"][0];
        assert_eq!(rec["sessions"].as_array().unwrap().len(), 4);
        assert_eq!(rec["completedPomodoros"], 3);
        assert_eq!(rec["totalFocusMinutes"], 75);
        assert_eq!(rec["tasksCompleted"], 3);
    }

    #[test]
    fn parity_30_history_record_without_date_kept_once_told_apart_by_content() {
        let orphan = json!({
            "completedPomodoros": 1,
            "totalFocusMinutes": 25,
            "tasksCompleted": 0,
            "sessions": []
        });
        let mut orphan2 = orphan.clone();
        orphan2["completedPomodoros"] = json!(2);
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "history", orphan.clone(), EntityKind::History);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "history", orphan, EntityKind::History);
        push_item(&mut local, "history", orphan2, EntityKind::History);

        let once = fold(&local, &remote);
        let pomos: Vec<i64> = plain(&once)["history"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["completedPomodoros"].as_i64().unwrap())
            .collect();
        assert_eq!(pomos, vec![1, 2]);
        assert_eq!(plain(&fold(&local, &once))["history"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn parity_31_history_as_long_as_compacted_remote_folds_in_linear_time() {
        // 2000 days x 6 sessions each (matching Desktop first-sync-fold.spec.ts:363)
        let days: usize = 2000;
        let mut history = Vec::with_capacity(days);
        let (mut y, mut m, mut d) = (2028_i32, 1_u32, 1_u32);
        let days_in_month = |yr: i32, mo: u32| -> u32 {
            match mo {
                1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
                4 | 6 | 9 | 11 => 30,
                2 => if (yr % 4 == 0 && yr % 100 != 0) || (yr % 400 == 0) { 29 } else { 28 },
                _ => 30,
            }
        };
        for _ in 0..days {
            let date = format!("{y:04}-{m:02}-{d:02}");
            let sessions: Vec<JsonValue> = [8, 9, 10, 11, 12, 13]
                .iter()
                .map(|&h| focus(&date, h))
                .collect();
            history.push(json!({
                "date": date,
                "completedPomodoros": 6,
                "totalFocusMinutes": 150,
                "tasksCompleted": 2,
                "sessions": sessions
            }));
            d += 1;
            if d > days_in_month(y, m) {
                d = 1;
                m += 1;
                if m > 12 {
                    m = 1;
                    y += 1;
                }
            }
        }
        let mut r_init = empty_state();
        r_init["history"] = JsonValue::Array(history.clone());
        let mut l_init = empty_state();
        l_init["history"] = JsonValue::Array(history);
        let remote = remote_doc(r_init);
        let local = local_doc(l_init);

        let started = std::time::Instant::now();
        let folded = fold(&local, &remote);
        let elapsed = started.elapsed();

        // Linear-time guard: `< 2s` in release; `< 8s` in debug (unoptimized JSON/session hashing).
        let bound = if cfg!(debug_assertions) {
            std::time::Duration::from_secs(8)
        } else {
            std::time::Duration::from_secs(2)
        };
        assert!(
            elapsed < bound,
            "2000-day history fold took {:?}, expected < {:?}",
            elapsed,
            bound
        );
        let out = plain(&folded);
        assert_eq!(out["history"].as_array().unwrap().len(), days);
        assert_eq!(out["history"][0]["sessions"].as_array().unwrap().len(), 6);
        assert_eq!(out["history"][days - 1]["completedPomodoros"], 6);
    }

    #[test]
    fn parity_31b_history_2000_mutating_shared_days_folds_in_linear_time() {
        // automerge 0.10.0 runs O(total_ops) `seek_list_opid_slow` / `find_op_by_id_and_vis_slow`
        // under `cfg(debug_assertions)`, so run 2000 mutating days in release (~<1.5s) and 50 in debug.
        let days: usize = if cfg!(debug_assertions) { 50 } else { 2000 };
        let mut r_history = Vec::with_capacity(days);
        let mut l_history = Vec::with_capacity(days);
        let (mut y, mut m, mut d) = (2028_i32, 1_u32, 1_u32);
        let days_in_month = |yr: i32, mo: u32| -> u32 {
            match mo {
                1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
                4 | 6 | 9 | 11 => 30,
                2 => if (yr % 4 == 0 && yr % 100 != 0) || (yr % 400 == 0) { 29 } else { 28 },
                _ => 30,
            }
        };
        for _ in 0..days {
            let date = format!("{y:04}-{m:02}-{d:02}");
            r_history.push(json!({
                "date": date,
                "completedPomodoros": 1,
                "totalFocusMinutes": 25,
                "tasksCompleted": 0,
                "sessions": [focus(&date, 8)]
            }));
            l_history.push(json!({
                "date": date,
                "completedPomodoros": 2,
                "totalFocusMinutes": 50,
                "tasksCompleted": 1,
                "sessions": [focus(&date, 8), focus(&date, 14)]
            }));
            d += 1;
            if d > days_in_month(y, m) {
                d = 1;
                m += 1;
                if m > 12 {
                    m = 1;
                    y += 1;
                }
            }
        }
        let mut r_init = empty_state();
        r_init["history"] = JsonValue::Array(r_history);
        let mut l_init = empty_state();
        l_init["history"] = JsonValue::Array(l_history);
        let remote = remote_doc(r_init);
        let local = local_doc(l_init);

        let started = std::time::Instant::now();
        let folded = fold(&local, &remote);
        let elapsed = started.elapsed();

        let bound = if cfg!(debug_assertions) {
            std::time::Duration::from_secs(12)
        } else {
            std::time::Duration::from_secs(2)
        };
        assert!(
            elapsed < bound,
            "{days} mutating-day history fold took {:?}, expected < {:?}",
            elapsed,
            bound
        );
        let out = plain(&folded);
        assert_eq!(out["history"].as_array().unwrap().len(), days);
        assert_eq!(out["history"][0]["sessions"].as_array().unwrap().len(), 2);
        assert_eq!(out["history"][days - 1]["completedPomodoros"], 2);
    }

    #[test]
    fn parity_32_history_shared_day_with_totals_but_no_sessions_keeps_larger_totals() {
        let day = "2031-01-10";
        let mut remote = remote_doc(empty_state());
        push_item(
            &mut remote,
            "history",
            json!({"date": day, "completedPomodoros": 2, "totalFocusMinutes": 50, "tasksCompleted": 1, "sessions": []}),
            EntityKind::History,
        );
        let mut local = local_doc(empty_state());
        push_item(
            &mut local,
            "history",
            json!({"date": day, "completedPomodoros": 6, "totalFocusMinutes": 150, "tasksCompleted": 4, "sessions": []}),
            EntityKind::History,
        );
        let rec = &plain(&fold(&local, &remote))["history"][0];
        assert_eq!(rec["completedPomodoros"], 6);
        assert_eq!(rec["totalFocusMinutes"], 150);
        assert_eq!(rec["tasksCompleted"], 4);
    }

    #[test]
    fn parity_33_history_two_local_records_of_one_day_are_united() {
        let day = "2031-01-10";
        let remote = remote_doc(empty_state());
        let mut local = local_doc(empty_state());
        push_item(
            &mut local,
            "history",
            json!({"date": day, "completedPomodoros": 1, "totalFocusMinutes": 25, "tasksCompleted": 0, "sessions": [focus(day, 9)]}),
            EntityKind::History,
        );
        push_item(
            &mut local,
            "history",
            json!({"date": day, "completedPomodoros": 1, "totalFocusMinutes": 25, "tasksCompleted": 0, "sessions": [focus(day, 10)]}),
            EntityKind::History,
        );
        let out = plain(&fold(&local, &remote));
        assert_eq!(out["history"].as_array().unwrap().len(), 1);
        assert_eq!(out["history"][0]["sessions"].as_array().unwrap().len(), 2);
        assert_eq!(out["history"][0]["completedPomodoros"], 2);
        assert_eq!(out["history"][0]["totalFocusMinutes"], 50);
    }

    #[test]
    fn parity_34_history_remote_day_with_no_sessions_list_gets_local_sessions() {
        let day = "2031-01-10";
        let mut remote = remote_doc(empty_state());
        push_item(
            &mut remote,
            "history",
            json!({"date": day, "completedPomodoros": 1, "totalFocusMinutes": 25, "tasksCompleted": 0}),
            EntityKind::History,
        );
        let mut local = local_doc(empty_state());
        push_item(
            &mut local,
            "history",
            json!({"date": day, "completedPomodoros": 1, "totalFocusMinutes": 25, "tasksCompleted": 0, "sessions": [focus(day, 9)]}),
            EntityKind::History,
        );
        let out = plain(&fold(&local, &remote));
        assert_eq!(out["history"][0]["sessions"], json!([focus(day, 9)]));
        assert_eq!(out["history"][0]["completedPomodoros"], 2);
        assert_eq!(out["history"][0]["totalFocusMinutes"], 50);
    }

    #[test]
    fn parity_35_history_minutes_of_new_session_are_the_time_it_ran() {
        let day = "2031-01-10";
        let long_session = json!({
            "startedAt": format!("{day}T14:00:00.000Z"),
            "endedAt": format!("{day}T14:40:00.000Z"),
            "type": "focus",
            "completed": true
        });
        let mut remote = remote_doc(empty_state());
        push_item(
            &mut remote,
            "history",
            json!({"date": day, "completedPomodoros": 1, "totalFocusMinutes": 25, "tasksCompleted": 0, "sessions": [focus(day, 9)]}),
            EntityKind::History,
        );
        let mut local = local_doc(empty_state());
        push_item(
            &mut local,
            "history",
            json!({"date": day, "completedPomodoros": 0, "totalFocusMinutes": 0, "tasksCompleted": 0, "sessions": [focus(day, 9), long_session]}),
            EntityKind::History,
        );
        let rec = &plain(&fold(&local, &remote))["history"][0];
        assert_eq!(rec["completedPomodoros"], 2);
        assert_eq!(rec["totalFocusMinutes"], 65);
    }

    #[test]
    fn parity_36_history_shared_day_whose_local_sessions_all_on_remote_adds_nothing() {
        let day = "2031-01-10";
        let same = json!({
            "date": day,
            "completedPomodoros": 1,
            "totalFocusMinutes": 25,
            "tasksCompleted": 0,
            "sessions": [focus(day, 9)]
        });
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "history", same.clone(), EntityKind::History);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "history", same.clone(), EntityKind::History);
        assert_eq!(plain(&fold(&local, &remote))["history"], json!([same]));
    }

    // --- blank ID (Case 37) ---

    #[test]
    fn parity_37_empty_or_blank_id_is_no_id_kept_told_apart_by_content() {
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "habits", json!({"id": "", "name": "remote one"}), EntityKind::Habit);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "habits", json!({"id": "", "name": "local one"}), EntityKind::Habit);
        push_item(&mut local, "habits", json!({"id": " ", "name": "local two"}), EntityKind::Habit);
        push_item(&mut local, "habits", json!({"id": " ", "name": "local three"}), EntityKind::Habit);

        let out = plain(&fold(&local, &remote));
        let names: Vec<&str> = out["habits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["remote one", "local one", "local two", "local three"]);
    }

    // --- reviews (Cases 38–49) ---

    #[test]
    fn parity_38_review_finished_on_both_sides_keeps_remote() {
        let week = "2031-01-06";
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "reviews", review_item("r-remote", week, true, "c-1"), EntityKind::Review);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "reviews", review_item("r-local", week, true, "c-1"), EntityKind::Review);
        assert_eq!(ids(&plain(&fold(&local, &remote))["reviews"]), vec!["r-remote"]);
    }

    #[test]
    fn parity_39_review_remote_draft_replaced_by_local_finished() {
        let week = "2031-01-06";
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "reviews", review_item("r-remote", week, false, "c-1"), EntityKind::Review);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "reviews", review_item("r-local", week, true, "c-1"), EntityKind::Review);
        let out = plain(&fold(&local, &remote));
        assert_eq!(out["reviews"].as_array().unwrap().len(), 1);
        assert_eq!(out["reviews"][0]["id"], "r-local");
        assert_eq!(out["reviews"][0]["completedAt"], AT);
    }

    #[test]
    fn parity_40_review_local_draft_does_not_replace_finished_remote() {
        let week = "2031-01-06";
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "reviews", review_item("r-remote", week, true, "c-1"), EntityKind::Review);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "reviews", review_item("r-local", week, false, "c-1"), EntityKind::Review);
        assert_eq!(ids(&plain(&fold(&local, &remote))["reviews"]), vec!["r-remote"]);
    }

    #[test]
    fn parity_41_review_finished_replaces_remote_draft_of_same_id() {
        let week = "2031-01-06";
        let id = format!("draft-{week}");
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "reviews", review_item(&id, week, false, "c-1"), EntityKind::Review);
        let mut local = local_doc(empty_state());
        let mut done = review_item(&id, week, true, "c-1");
        done["entries"] = json!([{"keyResultId": "k", "currentValue": 9}]);
        push_item(&mut local, "reviews", done, EntityKind::Review);

        let out = plain(&fold(&local, &remote));
        assert_eq!(out["reviews"].as_array().unwrap().len(), 1);
        assert_eq!(out["reviews"][0]["id"], id);
        assert_eq!(out["reviews"][0]["completedAt"], AT);
        assert_eq!(out["reviews"][0]["entries"][0]["currentValue"], 9);
    }

    #[test]
    fn parity_42_review_same_id_finished_on_remote_stays_whatever_local_has() {
        let week = "2031-01-06";
        let id = format!("draft-{week}");
        let mut remote = remote_doc(empty_state());
        let mut r_done = review_item(&id, week, true, "c-1");
        r_done["entries"] = json!([{"keyResultId": "k", "currentValue": 1}]);
        push_item(&mut remote, "reviews", r_done, EntityKind::Review);

        let mut finished_here = local_doc(empty_state());
        let mut l_done = review_item(&id, week, true, "c-1");
        l_done["entries"] = json!([{"keyResultId": "k", "currentValue": 2}]);
        push_item(&mut finished_here, "reviews", l_done, EntityKind::Review);

        let mut draft_here = local_doc(empty_state());
        push_item(&mut draft_here, "reviews", review_item(&id, week, false, "c-1"), EntityKind::Review);

        assert_eq!(
            plain(&fold(&finished_here, &remote))["reviews"][0]["entries"][0]["currentValue"],
            1
        );
        assert_eq!(
            plain(&fold(&draft_here, &remote))["reviews"][0]["completedAt"],
            AT
        );
    }

    #[test]
    fn parity_43_review_two_of_one_week_on_local_keeps_finished_in_either_order() {
        let week = "2031-01-06";
        let remote = remote_doc(empty_state());
        let mut draft_first = local_doc(empty_state());
        push_item(&mut draft_first, "reviews", review_item("r-draft", week, false, "c-1"), EntityKind::Review);
        push_item(&mut draft_first, "reviews", review_item("r-done", week, true, "c-1"), EntityKind::Review);

        let mut done_first = local_doc(empty_state());
        push_item(&mut done_first, "reviews", review_item("r-done", week, true, "c-1"), EntityKind::Review);
        push_item(&mut done_first, "reviews", review_item("r-draft", week, false, "c-1"), EntityKind::Review);

        assert_eq!(ids(&plain(&fold(&draft_first, &remote))["reviews"]), vec!["r-done"]);
        assert_eq!(ids(&plain(&fold(&done_first, &remote))["reviews"]), vec!["r-done"]);
    }

    #[test]
    fn parity_44_review_remote_holding_draft_and_finished_of_one_week_counts_finished() {
        let week = "2031-01-06";
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "reviews", review_item("r-draft", week, false, "c-1"), EntityKind::Review);
        push_item(&mut remote, "reviews", review_item("r-done", week, true, "c-1"), EntityKind::Review);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "reviews", review_item("r-other", week, true, "c-1"), EntityKind::Review);
        assert_eq!(ids(&plain(&fold(&local, &remote))["reviews"]), vec!["r-draft", "r-done"]);
    }

    #[test]
    fn parity_45_review_replaced_draft_id_is_free_for_another_week() {
        let week = "2031-01-06";
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "reviews", review_item("r1", week, false, "c-1"), EntityKind::Review);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "reviews", review_item("r-done", week, true, "c-1"), EntityKind::Review);
        push_item(&mut local, "reviews", review_item("r1", "2031-01-13", true, "c-1"), EntityKind::Review);
        let out = plain(&fold(&local, &remote));
        let pairs: Vec<(&str, &str)> = out["reviews"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["id"].as_str().unwrap(), r["weekStartDate"].as_str().unwrap()))
            .collect();
        assert_eq!(pairs, vec![("r-done", week), ("r1", "2031-01-13")]);
    }

    #[test]
    fn parity_46_review_finished_replacing_remote_draft_follows_adopted_cycle() {
        let week = "2031-01-06";
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "cycles", cycle("c-remote", 0, 2031), EntityKind::Cycle);
        push_item(&mut remote, "reviews", review_item("r-remote", week, false, "c-remote"), EntityKind::Review);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "cycles", cycle("c-local", 0, 2031), EntityKind::Cycle);
        push_item(&mut local, "reviews", review_item("r-local", week, true, "c-local"), EntityKind::Review);
        let out = plain(&fold(&local, &remote));
        let pairs: Vec<(&str, &str)> = out["reviews"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["id"].as_str().unwrap(), r["cycleId"].as_str().unwrap()))
            .collect();
        assert_eq!(pairs, vec![("r-local", "c-remote")]);
    }

    #[test]
    fn parity_47_review_two_finished_of_new_week_on_local_keeps_first() {
        let week = "2031-01-06";
        let mut local = local_doc(empty_state());
        push_item(&mut local, "reviews", review_item("r-1", week, true, "c-1"), EntityKind::Review);
        push_item(&mut local, "reviews", review_item("r-2", week, true, "c-1"), EntityKind::Review);
        assert_eq!(ids(&plain(&fold(&local, &remote_doc(empty_state())))["reviews"]), vec!["r-1"]);
    }

    #[test]
    fn parity_48_review_id_of_review_that_replaced_draft_is_taken() {
        let week = "2031-01-06";
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "reviews", review_item("r1", week, false, "c-1"), EntityKind::Review);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "reviews", review_item("a", week, true, "c-1"), EntityKind::Review);
        push_item(&mut local, "reviews", review_item("a", "2031-01-13", true, "c-1"), EntityKind::Review);
        let out = plain(&fold(&local, &remote));
        let pairs: Vec<(&str, &str)> = out["reviews"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["id"].as_str().unwrap(), r["weekStartDate"].as_str().unwrap()))
            .collect();
        assert_eq!(pairs, vec![("a", week)]);
    }

    #[test]
    fn parity_49_reviews_of_different_weeks_kept_and_follow_adopted_cycle() {
        let week = "2031-01-06";
        let mut remote = remote_doc(empty_state());
        push_item(&mut remote, "cycles", cycle("c-remote", 0, 2031), EntityKind::Cycle);
        push_item(&mut remote, "reviews", review_item("r-remote", week, true, "c-remote"), EntityKind::Review);
        let mut local = local_doc(empty_state());
        push_item(&mut local, "cycles", cycle("c-local", 0, 2031), EntityKind::Cycle);
        push_item(&mut local, "reviews", review_item("r-local", "2031-01-13", true, "c-local"), EntityKind::Review);
        let out = plain(&fold(&local, &remote));
        let pairs: Vec<(&str, &str)> = out["reviews"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["id"].as_str().unwrap(), r["cycleId"].as_str().unwrap()))
            .collect();
        assert_eq!(pairs, vec![("r-remote", "c-remote"), ("r-local", "c-remote")]);
    }

    // --- which remote cycle adopts a local one (Cases 50–52) ---

    fn adopted_cycle_id(remote_cycles: Vec<JsonValue>, remote_goals: Vec<JsonValue>) -> String {
        let mut remote = remote_doc(empty_state());
        for c in remote_cycles {
            push_item(&mut remote, "cycles", c, EntityKind::Cycle);
        }
        for g in remote_goals {
            push_item(&mut remote, "objectives", g, EntityKind::Objective);
        }
        let mut local = local_doc(empty_state());
        push_item(&mut local, "cycles", cycle("c-local", 0, 2031), EntityKind::Cycle);
        push_item(&mut local, "objectives", objective("o-local", "c-local"), EntityKind::Objective);
        plain(&fold(&local, &remote))["objectives"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["id"] == "o-local")
            .unwrap()["cycleId"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    #[test]
    fn parity_50_adopted_cycle_prefers_twin_with_goals_even_when_newer() {
        let mut older = cycle("c-b", 0, 2031);
        older["createdAt"] = json!("2031-01-01T00:00:00.000Z");
        let mut newer = cycle("c-a", 0, 2031);
        newer["createdAt"] = json!("2031-01-09T00:00:00.000Z");
        assert_eq!(adopted_cycle_id(vec![older, newer], vec![objective("o-remote", "c-a")]), "c-a");
    }

    #[test]
    fn parity_51_adopted_cycle_else_oldest_twin() {
        let mut older = cycle("c-b", 0, 2031);
        older["createdAt"] = json!("2031-01-01T00:00:00.000Z");
        let mut newer = cycle("c-a", 0, 2031);
        newer["createdAt"] = json!("2031-01-09T00:00:00.000Z");
        assert_eq!(adopted_cycle_id(vec![newer, older], vec![]), "c-b");
    }

    #[test]
    fn parity_52_adopted_cycle_else_lowest_id() {
        let a = cycle("c-a", 0, 2031);
        let b = cycle("c-b", 0, 2031);
        assert_eq!(adopted_cycle_id(vec![b, a], vec![]), "c-a");
    }

    // --- a remote written by legacy mobile (scalar strings, Cases 53–54) ---

    fn legacy_scalar_mobile_remote() -> Automerge {
        let mut remote = remote_doc(empty_state());
        run_tx(&mut remote, "legacy scalar remote", |tx| {
            let hl = ensure_root_list(tx, "habits")?;
            let h = tx.insert_object(&hl, 0, ObjType::Map).map_err(|e| e.to_string())?;
            tx.put(&h, "id", "h-1").map_err(|e| e.to_string())?;
            tx.put(&h, "name", "Read").map_err(|e| e.to_string())?;
            tx.put(&h, "status", "in_progress").map_err(|e| e.to_string())?;
            tx.put_object(&h, "ticks", ObjType::List).map_err(|e| e.to_string())?;
            tx.put(&h, "createdAt", AT).map_err(|e| e.to_string())?;
            tx.put(&h, "updatedAt", AT).map_err(|e| e.to_string())?;

            let tl = ensure_root_list(tx, "tasks")?;
            let t = tx.insert_object(&tl, 0, ObjType::Map).map_err(|e| e.to_string())?;
            tx.put(&t, "id", "t-1").map_err(|e| e.to_string())?;
            tx.put(&t, "title", "Remote task").map_err(|e| e.to_string())?;
            tx.put(&t, "isCompleted", false).map_err(|e| e.to_string())?;
            tx.put_object(&t, "todos", ObjType::List).map_err(|e| e.to_string())?;
            tx.put_object(&t, "comments", ObjType::List).map_err(|e| e.to_string())?;

            let cl = ensure_root_list(tx, "cycles")?;
            let c = tx.insert_object(&cl, 0, ObjType::Map).map_err(|e| e.to_string())?;
            tx.put(&c, "id", "c-1").map_err(|e| e.to_string())?;
            tx.put(&c, "name", "January").map_err(|e| e.to_string())?;
            tx.put(&c, "month", 0_i64).map_err(|e| e.to_string())?;
            tx.put(&c, "year", 2031_i64).map_err(|e| e.to_string())?;
            tx.put(&c, "isActive", false).map_err(|e| e.to_string())?;
            tx.put(&c, "createdAt", AT).map_err(|e| e.to_string())?;

            let ol = ensure_root_list(tx, "objectives")?;
            let o = tx.insert_object(&ol, 0, ObjType::Map).map_err(|e| e.to_string())?;
            tx.put(&o, "id", "o-1").map_err(|e| e.to_string())?;
            tx.put(&o, "cycleId", "c-1").map_err(|e| e.to_string())?;
            tx.put(&o, "title", "Remote goal").map_err(|e| e.to_string())?;
            tx.put(&o, "order", 0_i64).map_err(|e| e.to_string())?;
            tx.put(&o, "createdAt", AT).map_err(|e| e.to_string())?;

            let rl = ensure_root_list(tx, "reviews")?;
            let r = tx.insert_object(&rl, 0, ObjType::Map).map_err(|e| e.to_string())?;
            tx.put(&r, "id", "r-1").map_err(|e| e.to_string())?;
            tx.put(&r, "cycleId", "c-1").map_err(|e| e.to_string())?;
            tx.put(&r, "weekStartDate", "2031-01-06").map_err(|e| e.to_string())?;
            tx.put(&r, "completedAt", AT).map_err(|e| e.to_string())?;
            tx.put_object(&r, "entries", ObjType::List).map_err(|e| e.to_string())?;

            let hist = ensure_root_list(tx, "history")?;
            let day = tx.insert_object(&hist, 0, ObjType::Map).map_err(|e| e.to_string())?;
            tx.put(&day, "date", "2031-01-10").map_err(|e| e.to_string())?;
            tx.put(&day, "completedPomodoros", 1_i64).map_err(|e| e.to_string())?;
            tx.put(&day, "totalFocusMinutes", 25_i64).map_err(|e| e.to_string())?;
            tx.put(&day, "tasksCompleted", 0_i64).map_err(|e| e.to_string())?;
            let sl = tx.put_object(&day, "sessions", ObjType::List).map_err(|e| e.to_string())?;
            let s = tx.insert_object(&sl, 0, ObjType::Map).map_err(|e| e.to_string())?;
            tx.put(&s, "startedAt", "2031-01-10T09:00:00.000Z").map_err(|e| e.to_string())?;
            tx.put(&s, "endedAt", "2031-01-10T09:25:00.000Z").map_err(|e| e.to_string())?;
            tx.put(&s, "type", "focus").map_err(|e| e.to_string())?;
            tx.put(&s, "completed", true).map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();
        remote
    }

    #[test]
    fn parity_53_mobile_scalar_remote_items_not_duplicated_and_remote_version_stays() {
        let mut local = local_doc(empty_state());
        push_item(&mut local, "habits", habit("h-1", "Local name"), EntityKind::Habit);
        push_item(&mut local, "habits", habit("h-2", "h-2"), EntityKind::Habit);
        push_item(&mut local, "tasks", task_item("t-1"), EntityKind::Task);
        push_item(&mut local, "tasks", task_item("t-2"), EntityKind::Task);
        push_item(&mut local, "reviews", json!({"id": "r-local", "cycleId": "c-local", "weekStartDate": "2031-01-06", "completedAt": AT, "entries": []}), EntityKind::Review);
        push_item(&mut local, "history", json!({"date": "2031-01-10", "completedPomodoros": 1, "totalFocusMinutes": 25, "tasksCompleted": 0, "sessions": [focus("2031-01-10", 9)]}), EntityKind::History);

        let out = plain(&fold(&local, &legacy_scalar_mobile_remote()));
        let habit_pairs: Vec<(&str, &str)> = out["habits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| (h["id"].as_str().unwrap(), h["name"].as_str().unwrap()))
            .collect();
        assert_eq!(habit_pairs, vec![("h-1", "Read"), ("h-2", "h-2")]);
        let task_pairs: Vec<(&str, &str)> = out["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| (t["id"].as_str().unwrap(), t["title"].as_str().unwrap()))
            .collect();
        assert_eq!(task_pairs, vec![("t-1", "Remote task"), ("t-2", "t-2")]);
        assert_eq!(ids(&out["reviews"]), vec!["r-1"]);
        assert_eq!(out["history"].as_array().unwrap().len(), 1);
        assert_eq!(out["history"][0]["completedPomodoros"], 1);
        assert_eq!(out["history"][0]["totalFocusMinutes"], 25);
        assert_eq!(out["history"][0]["sessions"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn parity_54_mobile_scalar_remote_adopts_local_cycle_for_same_month() {
        let mut local = local_doc(empty_state());
        push_item(&mut local, "cycles", cycle("c-local", 0, 2031), EntityKind::Cycle);
        push_item(&mut local, "objectives", objective("o-local", "c-local"), EntityKind::Objective);

        let out = plain(&fold(&local, &legacy_scalar_mobile_remote()));
        assert_eq!(ids(&out["cycles"]), vec!["c-1"]);
        let obj_pairs: Vec<(&str, &str)> = out["objectives"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| (o["id"].as_str().unwrap(), o["cycleId"].as_str().unwrap()))
            .collect();
        assert_eq!(obj_pairs, vec![("o-1", "c-1"), ("o-local", "c-1")]);
    }
}
