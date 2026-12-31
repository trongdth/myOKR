//! Automerge 0.10.0 codec, `ObjType::Text` interoperability, canonical ID
//! resolution, transaction helpers, and shared cycle tie-breaking.

use std::collections::HashSet;

use automerge::transaction::{CommitOptions, Failure, Transactable, Transaction};
use automerge::{Automerge, ObjId, ObjType, Prop, ReadDoc, ScalarValue, Value as AmValue, ROOT};
use serde_json::{Map as JsonMap, Number as JsonNumber, Value as JsonValue};

/// Maximum recursion depth for reading/writing/copying Automerge trees
/// (prevents stack overflow on deeply nested malicious documents).
pub const MAX_DEPTH: usize = 64;

/// Maximum JS safe integer magnitude (`2^53 - 1`).
pub const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

/// Default canonical ID max UTF-16 length (matches Desktop `WRITE_CAPS.MAX_ID_CHARS`).
pub const MAX_ID_CHARS: usize = 160;

/// Prototype-polluting keys stripped on write (Rule 7).
pub const UNSAFE_KEYS: &[&str] = &["__proto__", "constructor", "prototype"];

pub fn is_unsafe_key(key: &str) -> bool {
    UNSAFE_KEYS.contains(&key)
}

/// Formats a structured error string parsed by Dart `CrdtWriteException(code, message)`.
pub fn err(code: &str, msg: impl std::fmt::Display) -> String {
    format!("[{code}] {msg}")
}

/// Runs an atomic Automerge transaction with a commit message and automatic
/// rollback on `Err`, returning `(result, heads_changed)`.
pub fn run_tx<O, F>(doc: &mut Automerge, message: &str, f: F) -> Result<(O, bool), String>
where
    F: FnOnce(&mut Transaction<'_>) -> Result<O, String>,
{
    let heads_before = doc.get_heads();
    let msg = message.to_owned();
    match doc.transact_with(|_| CommitOptions::default().with_message(msg), f) {
        Ok(success) => {
            let changed = doc.get_heads() != heads_before;
            Ok((success.result, changed))
        }
        Err(Failure { error, .. }) => Err(error),
    }
}

/// Entity context used to decide `ObjType::Text` write semantics (Q8):
/// prose fields use `update_text` (CRDT character merge), while token/ID/enum/
/// date/timestamp/unit/unknown fields use LWW `put_object(ObjType::Text) + splice_text`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntityKind {
    Root,
    Task,
    Todo,
    Comment,
    Objective,
    KeyResult,
    Habit,
    Cycle,
    Review,
    ReviewEntry,
    ReviewPrompt,
    History,
    Session,
    Settings,
    Generic,
}

pub fn is_prose_field(kind: EntityKind, key: &str) -> bool {
    matches!(
        (kind, key),
        (EntityKind::Task, "title" | "description")
            | (EntityKind::Todo, "text")
            | (EntityKind::Comment, "text")
            | (EntityKind::Objective, "title" | "description" | "reward")
            | (EntityKind::KeyResult, "title")
            | (EntityKind::Habit, "name")
            | (EntityKind::Cycle, "name")
            | (EntityKind::Review, "reflection")
            | (EntityKind::ReviewEntry, "note")
            | (EntityKind::ReviewPrompt, "text" | "answer")
    )
}

pub fn child_entity_kind(parent: EntityKind, key: &str) -> EntityKind {
    match (parent, key) {
        (EntityKind::Root, "tasks") => EntityKind::Task,
        (EntityKind::Root, "objectives") => EntityKind::Objective,
        (EntityKind::Root, "keyResults") => EntityKind::KeyResult,
        (EntityKind::Root, "habits") => EntityKind::Habit,
        (EntityKind::Root, "cycles") => EntityKind::Cycle,
        (EntityKind::Root, "reviews") => EntityKind::Review,
        (EntityKind::Root, "history") => EntityKind::History,
        (EntityKind::Root, "settings") => EntityKind::Settings,
        (EntityKind::Task, "todos") => EntityKind::Todo,
        (EntityKind::Task, "comments") => EntityKind::Comment,
        (EntityKind::Review, "entries") => EntityKind::ReviewEntry,
        (EntityKind::Review, "prompts") => EntityKind::ReviewPrompt,
        (EntityKind::History, "sessions") => EntityKind::Session,
        _ => EntityKind::Generic,
    }
}

/// Reads either an `ObjType::Text` object or a legacy `ScalarValue::Str` as a plain `String`.
/// Mirrors Desktop's `plainStr`.
pub fn read_plain_str<D: ReadDoc, P: Into<Prop>>(
    doc: &D,
    obj: &ObjId,
    prop: P,
) -> Option<String> {
    let (val, id) = doc.get(obj, prop).ok()??;
    match val {
        AmValue::Object(ObjType::Text) => doc.text(&id).ok(),
        AmValue::Scalar(s) => match s.as_ref() {
            ScalarValue::Str(smol) => Some(smol.to_string()),
            _ => None,
        },
        _ => None,
    }
}

/// Reads the `id` property of an Automerge map object as a plain `String` (or `""`).
/// Mirrors Desktop's `plainId`.
pub fn read_plain_id<D: ReadDoc>(doc: &D, obj: &ObjId) -> String {
    read_plain_str(doc, obj, "id").unwrap_or_default()
}

/// Reads a finite numeric property (`Int`, `Uint`, `F64`, `Counter`) as `f64`.
pub fn read_f64<D: ReadDoc, P: Into<Prop>>(doc: &D, obj: &ObjId, prop: P) -> Option<f64> {
    let (val, _) = doc.get(obj, prop).ok()??;
    match val {
        AmValue::Scalar(s) => match s.as_ref() {
            ScalarValue::Int(i) => Some(*i as f64),
            ScalarValue::Uint(u) => Some(*u as f64),
            ScalarValue::F64(f) if f.is_finite() => Some(*f),
            ScalarValue::Counter(c) => Some(i64::from(c) as f64),
            _ => None,
        },
        _ => None,
    }
}

/// Reads an integer property (`Int`, `Uint`, integral `F64`, `Counter`) as `i64`.
pub fn read_i64<D: ReadDoc, P: Into<Prop>>(doc: &D, obj: &ObjId, prop: P) -> Option<i64> {
    let (val, _) = doc.get(obj, prop).ok()??;
    match val {
        AmValue::Scalar(s) => match s.as_ref() {
            ScalarValue::Int(i) => Some(*i),
            ScalarValue::Uint(u) => i64::try_from(*u).ok(),
            ScalarValue::F64(f) if f.is_finite() && f.fract() == 0.0 => Some(*f as i64),
            ScalarValue::Counter(c) => Some(i64::from(c)),
            _ => None,
        },
        _ => None,
    }
}

/// Reads a boolean property.
pub fn read_bool<D: ReadDoc, P: Into<Prop>>(doc: &D, obj: &ObjId, prop: P) -> Option<bool> {
    let (val, _) = doc.get(obj, prop).ok()??;
    match val {
        AmValue::Scalar(s) => match s.as_ref() {
            ScalarValue::Boolean(b) => Some(*b),
            _ => None,
        },
        _ => None,
    }
}

/// Returns `true` if `prop` exists on `obj` and is non-null/non-empty string/truthy
/// (matches JS `Boolean(obj[prop])` for `completedAt` checks).
pub fn is_truthy_prop<D: ReadDoc, P: Into<Prop>>(doc: &D, obj: &ObjId, prop: P) -> bool {
    let Ok(Some((val, id))) = doc.get(obj, prop) else {
        return false;
    };
    match val {
        AmValue::Object(ObjType::Text) => doc.text(&id).map(|s| !s.is_empty()).unwrap_or(false),
        AmValue::Object(_) => true,
        AmValue::Scalar(s) => match s.as_ref() {
            ScalarValue::Null => false,
            ScalarValue::Boolean(b) => *b,
            ScalarValue::Str(smol) => !smol.is_empty(),
            ScalarValue::Int(i) => *i != 0,
            ScalarValue::Uint(u) => *u != 0,
            ScalarValue::F64(f) => f.is_finite() && *f != 0.0,
            ScalarValue::Counter(c) => i64::from(c) != 0,
            ScalarValue::Timestamp(t) => *t != 0,
            ScalarValue::Bytes(b) => !b.is_empty(),
            ScalarValue::Unknown { .. } => false,
        },
    }
}

/// Converts any finite integral `f64` in JS safe range to `i64` (turns `1.0 -> 1`, `-0.0 -> 0`).
pub fn canonical_json_number_from_f64(f: f64) -> Option<JsonNumber> {
    if !f.is_finite() {
        return None;
    }
    if f.fract() == 0.0 && (-MAX_SAFE_INT as f64..=MAX_SAFE_INT as f64).contains(&f) {
        let i = if f == 0.0 { 0i64 } else { f as i64 };
        return Some(JsonNumber::from(i));
    }
    JsonNumber::from_f64(f)
}

/// Extracts an integer from a JSON number, accepting integral floats like `2.0`.
pub fn json_as_i64(v: &JsonValue) -> Option<i64> {
    let n = v.as_number()?;
    if let Some(i) = n.as_i64() {
        return Some(i);
    }
    if let Some(u) = n.as_u64() {
        return i64::try_from(u).ok();
    }
    if let Some(f) = n.as_f64() {
        if f.is_finite()
            && f.fract() == 0.0
            && (-MAX_SAFE_INT as f64..=MAX_SAFE_INT as f64).contains(&f)
        {
            return Some(if f == 0.0 { 0 } else { f as i64 });
        }
    }
    None
}

/// True if `v` is a finite JSON number.
pub fn json_is_finite_number(v: &JsonValue) -> bool {
    v.as_f64().map(|f| f.is_finite()).unwrap_or(false)
}

/// Validates a 0-based calendar month (`0..=11`).
pub fn validate_month(month: i32) -> Result<i32, String> {
    if (0..=11).contains(&month) {
        Ok(month)
    } else {
        Err(err(
            "INVALID_INPUT",
            format!("Month must be between 0 and 11, got {month}"),
        ))
    }
}

/// Reads an Automerge object (or root) into `serde_json::Value`, decoding
/// `ObjType::Text` via `doc.text(&id)` into a JSON string.
pub fn read_map_to_json<D: ReadDoc>(doc: &D, obj: &ObjId) -> Result<JsonValue, String> {
    read_object_to_json(doc, obj, ObjType::Map, 0)
}

pub fn read_root_prop_to_json<D: ReadDoc>(doc: &D, key: &str) -> Result<JsonValue, String> {
    match doc.get(ROOT, key) {
        Ok(Some((val, id))) => read_value_to_json(doc, val, id, 0),
        Ok(None) => Ok(JsonValue::Null),
        Err(e) => Err(err("READ_ERROR", e)),
    }
}

fn read_object_to_json<D: ReadDoc>(
    doc: &D,
    id: &ObjId,
    obj_type: ObjType,
    depth: usize,
) -> Result<JsonValue, String> {
    if depth > MAX_DEPTH {
        return Err(err("MAX_DEPTH", "Automerge document nesting exceeds limit"));
    }
    match obj_type {
        ObjType::Text => {
            let text = doc.text(id).map_err(|e| err("READ_ERROR", e))?;
            Ok(JsonValue::String(text))
        }
        ObjType::List => {
            let len = doc.length(id);
            let mut arr = Vec::with_capacity(len);
            for i in 0..len {
                match doc.get(id, i) {
                    Ok(Some((val, child_id))) => {
                        arr.push(read_value_to_json(doc, val, child_id, depth + 1)?);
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
                    map.insert(key, read_value_to_json(doc, val, child_id, depth + 1)?);
                }
            }
            Ok(JsonValue::Object(map))
        }
    }
}

fn read_value_to_json<D: ReadDoc>(
    doc: &D,
    val: AmValue<'_>,
    id: ObjId,
    depth: usize,
) -> Result<JsonValue, String> {
    match val {
        AmValue::Object(obj_type) => read_object_to_json(doc, &id, obj_type, depth),
        AmValue::Scalar(s) => Ok(match s.as_ref() {
            ScalarValue::Null => JsonValue::Null,
            ScalarValue::Boolean(b) => JsonValue::Bool(*b),
            ScalarValue::Int(i) => JsonValue::Number((*i).into()),
            ScalarValue::Uint(u) => JsonValue::Number((*u).into()),
            ScalarValue::F64(f) => canonical_json_number_from_f64(*f)
                .map(JsonValue::Number)
                .unwrap_or(JsonValue::Null),
            ScalarValue::Str(smol) => JsonValue::String(smol.to_string()),
            ScalarValue::Counter(c) => JsonValue::Number(i64::from(c).into()),
            ScalarValue::Timestamp(ts) => JsonValue::Number((*ts).into()),
            ScalarValue::Bytes(b) => JsonValue::String(String::from_utf8_lossy(b).into_owned()),
            ScalarValue::Unknown { .. } => JsonValue::Null,
        }),
    }
}

/// Replaces `(obj, prop)` with a brand-new `ObjType::Text` (last-write-wins for
/// IDs, enums, dates, timestamps, units, and non-prose tokens).
pub fn put_text_lww<P: Into<Prop>>(
    tx: &mut Transaction<'_>,
    obj: &ObjId,
    prop: P,
    value: &str,
) -> Result<(), String> {
    let text_id = tx
        .put_object(obj, prop, ObjType::Text)
        .map_err(|e| err("WRITE_ERROR", e))?;
    if !value.is_empty() {
        tx.splice_text(&text_id, 0, 0, value)
            .map_err(|e| err("WRITE_ERROR", e))?;
    }
    Ok(())
}

/// Updates prose at `(obj, prop)` via `update_text` when an `ObjType::Text` already
/// exists (character-level CRDT merge), with a 0-op equality fast path; otherwise
/// creates a new `ObjType::Text`.
pub fn put_or_update_prose<P: Into<Prop> + Clone>(
    tx: &mut Transaction<'_>,
    obj: &ObjId,
    prop: P,
    value: &str,
) -> Result<(), String> {
    if let Ok(Some((AmValue::Object(ObjType::Text), existing_id))) = tx.get(obj, prop.clone()) {
        let existing = tx.text(&existing_id).map_err(|e| err("READ_ERROR", e))?;
        if existing == value {
            return Ok(());
        }
        tx.update_text(&existing_id, value)
            .map_err(|e| err("WRITE_ERROR", e))?;
        return Ok(());
    }
    put_text_lww(tx, obj, prop, value)
}

/// Inserts a new `ObjType::Text` element into a list at `index` in one CRDT op.
pub fn insert_text_elem(
    tx: &mut Transaction<'_>,
    list_id: &ObjId,
    index: usize,
    value: &str,
) -> Result<(), String> {
    let text_id = tx
        .insert_object(list_id, index, ObjType::Text)
        .map_err(|e| err("WRITE_ERROR", e))?;
    if !value.is_empty() {
        tx.splice_text(&text_id, 0, 0, value)
            .map_err(|e| err("WRITE_ERROR", e))?;
    }
    Ok(())
}

/// Puts a JSON scalar or nested object/array onto `(obj, key)` using `ObjType::Text`
/// for all strings (choosing `update_text` vs LWW per `EntityKind`).
pub fn put_json_field(
    tx: &mut Transaction<'_>,
    obj: &ObjId,
    key: &str,
    val: &JsonValue,
    parent_kind: EntityKind,
    depth: usize,
) -> Result<(), String> {
    if is_unsafe_key(key) {
        return Ok(());
    }
    if depth > MAX_DEPTH {
        return Err(err("MAX_DEPTH", "JSON payload nesting exceeds limit"));
    }
    match val {
        JsonValue::Null => {
            tx.put(obj, key, ()).map_err(|e| err("WRITE_ERROR", e))?;
        }
        JsonValue::Bool(b) => {
            tx.put(obj, key, *b).map_err(|e| err("WRITE_ERROR", e))?;
        }
        JsonValue::Number(n) => {
            put_json_number_map(tx, obj, key, n)?;
        }
        JsonValue::String(s) => {
            if is_prose_field(parent_kind, key) {
                put_or_update_prose(tx, obj, key, s)?;
            } else {
                put_text_lww(tx, obj, key, s)?;
            }
        }
        JsonValue::Array(arr) => {
            let child_kind = child_entity_kind(parent_kind, key);
            let list_id = tx
                .put_object(obj, key, ObjType::List)
                .map_err(|e| err("WRITE_ERROR", e))?;
            for (i, elem) in arr.iter().enumerate() {
                insert_json_elem(tx, &list_id, i, elem, child_kind, depth + 1)?;
            }
        }
        JsonValue::Object(map) => {
            let child_kind = child_entity_kind(parent_kind, key);
            let map_id = tx
                .put_object(obj, key, ObjType::Map)
                .map_err(|e| err("WRITE_ERROR", e))?;
            for (k, v) in map {
                put_json_field(tx, &map_id, k, v, child_kind, depth + 1)?;
            }
        }
    }
    Ok(())
}

/// Inserts a JSON value at `index` inside an Automerge `ObjType::List` without
/// double-op `insert(()) + put_object`.
pub fn insert_json_elem(
    tx: &mut Transaction<'_>,
    list_id: &ObjId,
    index: usize,
    val: &JsonValue,
    elem_kind: EntityKind,
    depth: usize,
) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(err("MAX_DEPTH", "JSON payload nesting exceeds limit"));
    }
    match val {
        JsonValue::Null => {
            tx.insert(list_id, index, ())
                .map_err(|e| err("WRITE_ERROR", e))?;
        }
        JsonValue::Bool(b) => {
            tx.insert(list_id, index, *b)
                .map_err(|e| err("WRITE_ERROR", e))?;
        }
        JsonValue::Number(n) => {
            insert_json_number_list(tx, list_id, index, n)?;
        }
        JsonValue::String(s) => {
            insert_text_elem(tx, list_id, index, s)?;
        }
        JsonValue::Array(arr) => {
            let nested_id = tx
                .insert_object(list_id, index, ObjType::List)
                .map_err(|e| err("WRITE_ERROR", e))?;
            for (i, elem) in arr.iter().enumerate() {
                insert_json_elem(tx, &nested_id, i, elem, EntityKind::Generic, depth + 1)?;
            }
        }
        JsonValue::Object(map) => {
            let map_id = tx
                .insert_object(list_id, index, ObjType::Map)
                .map_err(|e| err("WRITE_ERROR", e))?;
            for (k, v) in map {
                put_json_field(tx, &map_id, k, v, elem_kind, depth + 1)?;
            }
        }
    }
    Ok(())
}

/// Replaces an existing list element at `index` with a JSON value using `ObjType::Text`
/// for all strings.
pub fn replace_json_elem(
    tx: &mut Transaction<'_>,
    list_id: &ObjId,
    index: usize,
    val: &JsonValue,
    elem_kind: EntityKind,
    depth: usize,
) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(err("MAX_DEPTH", "JSON payload nesting exceeds limit"));
    }
    match val {
        JsonValue::Null => {
            tx.put(list_id, index, ())
                .map_err(|e| err("WRITE_ERROR", e))?;
        }
        JsonValue::Bool(b) => {
            tx.put(list_id, index, *b)
                .map_err(|e| err("WRITE_ERROR", e))?;
        }
        JsonValue::Number(n) => {
            put_json_number_list(tx, list_id, index, n)?;
        }
        JsonValue::String(s) => {
            put_text_lww(tx, list_id, index, s)?;
        }
        JsonValue::Array(arr) => {
            let nested_id = tx
                .put_object(list_id, index, ObjType::List)
                .map_err(|e| err("WRITE_ERROR", e))?;
            for (i, elem) in arr.iter().enumerate() {
                insert_json_elem(tx, &nested_id, i, elem, EntityKind::Generic, depth + 1)?;
            }
        }
        JsonValue::Object(map) => {
            let map_id = tx
                .put_object(list_id, index, ObjType::Map)
                .map_err(|e| err("WRITE_ERROR", e))?;
            for (k, v) in map {
                put_json_field(tx, &map_id, k, v, elem_kind, depth + 1)?;
            }
        }
    }
    Ok(())
}

fn put_json_number_map(
    tx: &mut Transaction<'_>,
    obj: &ObjId,
    key: &str,
    n: &JsonNumber,
) -> Result<(), String> {
    if let Some(i) = n.as_i64() {
        tx.put(obj, key, i).map_err(|e| err("WRITE_ERROR", e))?;
    } else if let Some(u) = n.as_u64() {
        tx.put(obj, key, u).map_err(|e| err("WRITE_ERROR", e))?;
    } else if let Some(f) = n.as_f64() {
        if f.is_finite() && f.fract() == 0.0 && (-MAX_SAFE_INT as f64..=MAX_SAFE_INT as f64).contains(&f)
        {
            let i = if f == 0.0 { 0i64 } else { f as i64 };
            tx.put(obj, key, i).map_err(|e| err("WRITE_ERROR", e))?;
        } else if f.is_finite() {
            tx.put(obj, key, f).map_err(|e| err("WRITE_ERROR", e))?;
        } else {
            tx.put(obj, key, ()).map_err(|e| err("WRITE_ERROR", e))?;
        }
    }
    Ok(())
}

fn put_json_number_list(
    tx: &mut Transaction<'_>,
    list_id: &ObjId,
    index: usize,
    n: &JsonNumber,
) -> Result<(), String> {
    if let Some(i) = n.as_i64() {
        tx.put(list_id, index, i)
            .map_err(|e| err("WRITE_ERROR", e))?;
    } else if let Some(u) = n.as_u64() {
        tx.put(list_id, index, u)
            .map_err(|e| err("WRITE_ERROR", e))?;
    } else if let Some(f) = n.as_f64() {
        if f.is_finite() && f.fract() == 0.0 && (-MAX_SAFE_INT as f64..=MAX_SAFE_INT as f64).contains(&f)
        {
            let i = if f == 0.0 { 0i64 } else { f as i64 };
            tx.put(list_id, index, i)
                .map_err(|e| err("WRITE_ERROR", e))?;
        } else if f.is_finite() {
            tx.put(list_id, index, f)
                .map_err(|e| err("WRITE_ERROR", e))?;
        } else {
            tx.put(list_id, index, ())
                .map_err(|e| err("WRITE_ERROR", e))?;
        }
    }
    Ok(())
}

fn insert_json_number_list(
    tx: &mut Transaction<'_>,
    list_id: &ObjId,
    index: usize,
    n: &JsonNumber,
) -> Result<(), String> {
    if let Some(i) = n.as_i64() {
        tx.insert(list_id, index, i)
            .map_err(|e| err("WRITE_ERROR", e))?;
    } else if let Some(u) = n.as_u64() {
        tx.insert(list_id, index, u)
            .map_err(|e| err("WRITE_ERROR", e))?;
    } else if let Some(f) = n.as_f64() {
        if f.is_finite() && f.fract() == 0.0 && (-MAX_SAFE_INT as f64..=MAX_SAFE_INT as f64).contains(&f)
        {
            let i = if f == 0.0 { 0i64 } else { f as i64 };
            tx.insert(list_id, index, i)
                .map_err(|e| err("WRITE_ERROR", e))?;
        } else if f.is_finite() {
            tx.insert(list_id, index, f)
                .map_err(|e| err("WRITE_ERROR", e))?;
        } else {
            tx.insert(list_id, index, ())
                .map_err(|e| err("WRITE_ERROR", e))?;
        }
    }
    Ok(())
}

/// Ensures `ROOT[key]` is an `ObjType::List` and returns its `ObjId`.
pub fn ensure_root_list(tx: &mut Transaction<'_>, key: &str) -> Result<ObjId, String> {
    if let Ok(Some((AmValue::Object(ObjType::List), id))) = tx.get(ROOT, key) {
        return Ok(id);
    }
    tx.put_object(ROOT, key, ObjType::List)
        .map_err(|e| err("WRITE_ERROR", e))
}

/// Returns `ROOT[key]`'s `ObjId` if it exists and is an `ObjType::List`.
pub fn get_root_list<D: ReadDoc>(doc: &D, key: &str) -> Option<ObjId> {
    match doc.get(ROOT, key) {
        Ok(Some((AmValue::Object(ObjType::List), id))) => Some(id),
        _ => None,
    }
}

/// Ensures `parent[key]` is an `ObjType::List` and returns its `ObjId`.
pub fn ensure_child_list(
    tx: &mut Transaction<'_>,
    parent: &ObjId,
    key: &str,
) -> Result<ObjId, String> {
    if let Ok(Some((AmValue::Object(ObjType::List), id))) = tx.get(parent, key) {
        return Ok(id);
    }
    tx.put_object(parent, key, ObjType::List)
        .map_err(|e| err("WRITE_ERROR", e))
}

/// Matches Desktop `normalizers.ts:hashHex64` using UTF-16 code units.
pub fn hash_hex_64_utf16(input: &str) -> String {
    let mut h1: u32 = 0x811c_9dc5;
    let mut h2: u32 = 0x9e37_79b9;
    for (i, ch) in input.encode_utf16().enumerate() {
        let ch32 = ch as u32;
        h1 = (h1 ^ ch32).wrapping_mul(0x0100_0193);
        h2 = (h2 ^ ch32.wrapping_add(i as u32)).wrapping_mul(0x85eb_ca6b);
    }
    format!("{h1:08x}{h2:08x}")
}

/// Matches Desktop `normalizers.ts:canonicalizeId` using UTF-16 code units.
pub fn canonicalize_id(raw: &str, max_len: usize) -> String {
    let utf16: Vec<u16> = raw.encode_utf16().collect();
    if utf16.len() <= max_len {
        return raw.to_owned();
    }
    let keep = max_len.saturating_sub(32).clamp(8, 48);
    let end = if keep > 0 && (0xd800..=0xdbff).contains(&utf16[keep - 1]) {
        keep - 1
    } else {
        keep
    };
    let prefix = String::from_utf16_lossy(&utf16[..end]);
    format!("{prefix}~{}~{}", hash_hex_64_utf16(raw), utf16.len())
}

/// Checks whether `id` is a synthetic `missing-(cycle|objective|kr|task|habit|review|todo|comment)-<digits>` ID.
pub fn is_synthetic_missing_id(id: &str) -> bool {
    let trimmed = id.trim();
    let Some(rest) = trimmed.strip_prefix("missing-") else {
        return false;
    };
    for kind in [
        "cycle-",
        "objective-",
        "kr-",
        "task-",
        "habit-",
        "review-",
        "todo-",
        "comment-",
    ] {
        if let Some(digits) = rest.strip_prefix(kind) {
            return !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit());
        }
    }
    false
}

/// Resolves an entity ID inside an Automerge list of maps, returning `Ok(Some((index, obj_id, stored_id)))`.
/// Supports exact match and canonicalized `<prefix>~<hash>~<len>` IDs; rejects blank and synthetic IDs.
pub fn resolve_entity_in_list<D: ReadDoc>(
    doc: &D,
    list_id: &ObjId,
    candidate_id: &str,
    kind_label: &str,
) -> Result<Option<(usize, ObjId, String)>, String> {
    let trimmed = candidate_id.trim();
    if trimmed.is_empty() {
        return Err(err("INVALID_INPUT", format!("{kind_label} ID must not be empty.")));
    }
    if is_synthetic_missing_id(trimmed) {
        return Err(err(
            "SYNTHETIC_ID",
            format!(
                "Cannot target synthetic {kind_label} ID \"{trimmed}\" (record lacks a persistent ID in Automerge)."
            ),
        ));
    }

    let len = doc.length(list_id);
    for i in 0..len {
        if let Ok(Some((AmValue::Object(ObjType::Map), item_id))) = doc.get(list_id, i) {
            let raw_id = read_plain_id(doc, &item_id);
            if raw_id == trimmed {
                return Ok(Some((i, item_id, raw_id)));
            }
        }
    }

    if trimmed.contains('~') {
        let mut matched: Option<(usize, ObjId, String)> = None;
        for i in 0..len {
            if let Ok(Some((AmValue::Object(ObjType::Map), item_id))) = doc.get(list_id, i) {
                let raw_id = read_plain_id(doc, &item_id);
                if raw_id.is_empty() {
                    continue;
                }
                if canonicalize_id(&raw_id, MAX_ID_CHARS) == trimmed {
                    if let Some((_, _, ref prev_id)) = matched {
                        if prev_id != &raw_id {
                            return Err(err(
                                "AMBIGUOUS_ID",
                                format!("Ambiguous canonicalized {kind_label} ID \"{trimmed}\"."),
                            ));
                        }
                    } else {
                        matched = Some((i, item_id, raw_id));
                    }
                }
            }
        }
        return Ok(matched);
    }

    Ok(None)
}

/// Checks whether `id` is free in an Automerge list of maps, returning `[CONFLICT]` if taken.
pub fn assert_id_is_free<D: ReadDoc>(
    doc: &D,
    list_id: &ObjId,
    id: &str,
    kind_label: &str,
) -> Result<(), String> {
    for i in 0..doc.length(list_id) {
        if let Ok(Some((AmValue::Object(ObjType::Map), item_id))) = doc.get(list_id, i) {
            if read_plain_id(doc, &item_id) == id {
                return Err(err("CONFLICT", format!("{kind_label} ID already exists: {id}")));
            }
        }
    }
    Ok(())
}

/// Cycle metadata used for Desktop's canonical twin-cycle tie-breaker (`pickMonthCycle`).
#[derive(Debug, Clone)]
pub struct CycleCandidate {
    pub obj_id: ObjId,
    pub id: String,
    pub month: i32,
    pub year: i32,
    pub created_at: String,
}

/// Collects all cycles with non-blank IDs and integer `month`/`year` from `ROOT["cycles"]`.
pub fn collect_cycles<D: ReadDoc>(doc: &D) -> Vec<CycleCandidate> {
    let Some(list_id) = get_root_list(doc, "cycles") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for i in 0..doc.length(&list_id) {
        if let Ok(Some((AmValue::Object(ObjType::Map), obj_id))) = doc.get(&list_id, i) {
            let id = read_plain_id(doc, &obj_id);
            if id.trim().is_empty() {
                continue;
            }
            let Some(month) = read_i64(doc, &obj_id, "month") else {
                continue;
            };
            let Some(year) = read_i64(doc, &obj_id, "year") else {
                continue;
            };
            let created_at = read_plain_str(doc, &obj_id, "createdAt").unwrap_or_default();
            out.push(CycleCandidate {
                obj_id,
                id,
                month: month as i32,
                year: year as i32,
                created_at,
            });
        }
    }
    out
}

/// Collects the set of `cycleId`s referenced by objectives in `ROOT["objectives"]`.
pub fn objective_cycle_ids<D: ReadDoc>(doc: &D) -> HashSet<String> {
    let mut set = HashSet::new();
    let Some(list_id) = get_root_list(doc, "objectives") else {
        return set;
    };
    for i in 0..doc.length(&list_id) {
        if let Ok(Some((AmValue::Object(ObjType::Map), obj_id))) = doc.get(&list_id, i) {
            if let Some(cid) = read_plain_str(doc, &obj_id, "cycleId") {
                if !cid.is_empty() {
                    set.insert(cid);
                }
            }
        }
    }
    set
}

/// Shared twin-cycle tie-breaker (`beats`): has goals -> oldest `createdAt` -> lowest `id`.
pub fn cycle_beats(
    a_id: &str,
    a_created_at: &str,
    b_id: &str,
    b_created_at: &str,
    with_goals: &HashSet<String>,
) -> bool {
    let goals_a = with_goals.contains(a_id);
    let goals_b = with_goals.contains(b_id);
    if goals_a != goals_b {
        return goals_a;
    }
    if a_created_at != b_created_at {
        return a_created_at < b_created_at;
    }
    a_id < b_id
}

/// Picks the canonical cycle for `(month, year)` matching Desktop `pickMonthCycle`.
pub fn pick_month_cycle<D: ReadDoc>(doc: &D, month: i32, year: i32) -> Option<CycleCandidate> {
    let with_goals = objective_cycle_ids(doc);
    let mut best: Option<CycleCandidate> = None;
    for c in collect_cycles(doc) {
        if c.month != month || c.year != year {
            continue;
        }
        let better = match &best {
            None => true,
            Some(prev) => cycle_beats(&c.id, &c.created_at, &prev.id, &prev.created_at, &with_goals),
        };
        if better {
            best = Some(c);
        }
    }
    best
}

pub fn month_name(month: i32, year: i32) -> String {
    const NAMES: [&str; 12] = [
        "January",
        "February",
        "March",
        "April",
        "May",
        "June",
        "July",
        "August",
        "September",
        "October",
        "November",
        "December",
    ];
    let name = if (0..12).contains(&month) {
        NAMES[month as usize]
    } else {
        "Month"
    };
    format!("{name} {year}")
}

pub fn completion_mode_unit(mode: &str) -> &'static str {
    match mode {
        "focus_hours" => "hours",
        "focus_pomodoros" => "pomodoros",
        "completed_tasks" => "tasks",
        "habit" => "ticks",
        _ => "%",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalize_id_matches_desktop_utf16_algorithm() {
        assert_eq!(canonicalize_id("short-id", 160), "short-id");
        let long_ascii = "a".repeat(200);
        let c = canonicalize_id(&long_ascii, 160);
        assert!(c.starts_with(&"a".repeat(48)));
        assert!(c.ends_with("~200"));
        assert_eq!(c.len(), 48 + 1 + 16 + 1 + 3);

        // Surrogate pair boundary check: emoji at UTF-16 index 47..48 must not split high surrogate.
        let emoji_boundary = format!("{}{}", "x".repeat(47), "🍅".repeat(80));
        let ce = canonicalize_id(&emoji_boundary, 160);
        assert!(ce.starts_with(&format!("{}~", "x".repeat(47))));
    }

    #[test]
    fn put_or_update_prose_is_zero_op_when_unchanged_and_handles_emoji() {
        let mut doc = Automerge::new();
        let (_, changed1) = run_tx(&mut doc, "init", |tx| {
            put_or_update_prose(tx, &ROOT, "title", "Ship 🍅🚀 👨‍👩‍👧‍👦")
        })
        .unwrap();
        assert!(changed1);

        let (_, changed2) = run_tx(&mut doc, "noop", |tx| {
            put_or_update_prose(tx, &ROOT, "title", "Ship 🍅🚀 👨‍👩‍👧‍👦")
        })
        .unwrap();
        assert!(!changed2, "unchanged prose must emit 0 CRDT ops");

        let (_, changed3) = run_tx(&mut doc, "edit", |tx| {
            put_or_update_prose(tx, &ROOT, "title", "Shipped 🍅🚀 Hoàn thành")
        })
        .unwrap();
        assert!(changed3);
        assert_eq!(
            read_plain_str(&doc, &ROOT, "title").as_deref(),
            Some("Shipped 🍅🚀 Hoàn thành")
        );
    }

    #[test]
    fn integer_floats_canonicalize_to_int() {
        let mut doc = Automerge::new();
        run_tx(&mut doc, "write numbers", |tx| {
            put_json_field(tx, &ROOT, "one", &serde_json::json!(1.0), EntityKind::Root, 0)?;
            put_json_field(tx, &ROOT, "negZero", &serde_json::json!(-0.0), EntityKind::Root, 0)?;
            put_json_field(tx, &ROOT, "frac", &serde_json::json!(1.5), EntityKind::Root, 0)?;
            Ok(())
        })
        .unwrap();
        let root_json = read_map_to_json(&doc, &ROOT).unwrap();
        assert_eq!(root_json["one"], serde_json::json!(1));
        assert_eq!(root_json["negZero"], serde_json::json!(0));
        assert_eq!(root_json["frac"], serde_json::json!(1.5));
    }
}
