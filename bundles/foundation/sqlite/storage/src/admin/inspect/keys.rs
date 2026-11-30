//! `Inspect`'s `tuples` and `raw` scopes: their checks, and each key of a
//! range as an item (plan Q3).

use std::ops::ControlFlow;

use doric_bundle::ContractError;
use doric_sqlite::{KeyRange, ReadTxn, refusal};
use prost::Message;
use prost_types::{Value, value::Kind};

use super::{Record, Scope, limit, record_json, tuple};
use crate::{
    keys::{self, Element},
    layout::{
        self, BlobHeader, DocumentHeader, StreamEntryHeader, StreamHead, TruncationMark,
        TypeDeclaration,
    },
    v2::{InspectRaw, InspectResponse, InspectTuples},
};

/// `tuples` checked into a [`Scope::Keys`], as [`super::check`] states. Pure.
pub(super) fn checked_tuples(tuples: &InspectTuples) -> Result<Scope, ContractError> {
    let bundle = &tuples.bundle;
    if bundle != doric_sqlite::DORIC && !bundle_id(bundle) {
        return Err(refusal(
            "invalid_input",
            format!("An Inspect bundle is a bundle id or doric; \"{bundle}\" is not."),
            "bundle",
            bundle.as_str().into(),
        ));
    }
    let mut start = format!("{bundle}/").into_bytes();
    for (index, value) in tuples.tuple.iter().enumerate() {
        let encoded = element(value).and_then(|element| keys::encode(&[element]).ok());
        let Some(encoded) = encoded else {
            return Err(refusal(
                "invalid_input",
                format!(
                    "An Inspect tuple holds null, booleans, finite numbers and strings; element {index} is not."
                ),
                "tuple",
                (index as f64).into(),
            ));
        };
        start.extend(encoded);
    }
    let limit = limit(tuples.limit)?;
    let mut end = start.clone();
    end.push(0xFF);
    let after = [tuples.after.as_slice(), &[0x00]].concat();
    Ok(Scope::Keys {
        start: start.max(after),
        end,
        limit,
    })
}

/// Whether `bundle` is a bundle id, `^[a-z][a-z0-9-]*$`.
fn bundle_id(bundle: &str) -> bool {
    let mut bytes = bundle.bytes();
    bytes.next().is_some_and(|first| first.is_ascii_lowercase())
        && bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// The tuple element of `value`: null, a boolean, a finite number or a
/// string; `None` for any other value.
fn element(value: &Value) -> Option<Element> {
    match value.kind.as_ref()? {
        Kind::NullValue(_) => Some(Element::Null),
        Kind::BoolValue(value) => Some(Element::Bool(*value)),
        Kind::NumberValue(value) if value.is_finite() => Some(Element::Number(*value)),
        Kind::StringValue(value) => Some(Element::String(value.clone())),
        _ => None,
    }
}

/// `raw` checked into a [`Scope::Keys`]: the limit only. Pure.
pub(super) fn checked_raw(raw: &InspectRaw) -> Result<Scope, ContractError> {
    Ok(Scope::Keys {
        start: raw.start.clone(),
        end: raw.end.clone(),
        limit: limit(raw.limit)?,
    })
}

/// The prefix and tuple of a whole key, as [`super::inspect`] states for
/// `Keys`, a mark key's position included. Pure; never fails.
pub(super) fn decoded(key: &[u8]) -> (String, Vec<Value>) {
    let Some(slash) = key.iter().position(|&byte| byte == b'/') else {
        return (String::new(), Vec::new());
    };
    let prefix = std::str::from_utf8(&key[..slash])
        .map(str::to_owned)
        .unwrap_or_default();
    let rest = &key[slash + 1..];
    if keys::decode(rest).is_ok() {
        return (prefix, tuple(rest));
    }
    (prefix, mark_tuple(rest).unwrap_or_default())
}

/// The tuple of a mark key without its prefix, `["stream.mark", stream, P]`,
/// or `None` when `rest` is no mark key.
fn mark_tuple(rest: &[u8]) -> Option<Vec<Value>> {
    let (_, position) = layout::mark_of(rest)?;
    let mut values = tuple(&rest[..rest.len() - 8]);
    values.push(Value {
        kind: Some(Kind::NumberValue(position as f64)),
    });
    Some(values)
}

/// Emits the items of `[start, end)` in `txn`, at most `limit`: keys-only
/// pages first, then one point read per key and its chunks, so it holds keys,
/// never every value. Stops without error when `emit` breaks.
pub(super) fn emit_range(
    txn: &mut dyn ReadTxn,
    start: &[u8],
    end: &[u8],
    limit: u32,
    emit: &mut dyn FnMut(InspectResponse) -> ControlFlow<()>,
) -> Result<(), ContractError> {
    if start >= end {
        return Ok(());
    }
    let range = KeyRange {
        start: start.to_vec(),
        end: end.to_vec(),
        reverse: false,
        keys_only: true,
    };
    let mut found = Vec::new();
    txn.range(&range, &mut |entry| {
        found.push(entry.key.to_vec());
        if found.len() < limit as usize {
            ControlFlow::Continue(())
        } else {
            ControlFlow::Break(())
        }
    })?;
    for key in found {
        let Some((value, version)) = txn.get(&key)? else {
            continue;
        };
        let (record, chunk) = item_of(key, value, version);
        if record.emit(txn, emit, &*chunk)?.is_break() {
            break;
        }
    }
    Ok(())
}

/// The key of a record's `n`th chunk.
type ChunkKey = Box<dyn Fn(u32) -> Vec<u8>>;

/// The record of one stored key, as [`super::inspect`] states for `Keys`,
/// with the keys of its chunks.
fn item_of(key: Vec<u8>, value: Vec<u8>, version: f64) -> (Record, ChunkKey) {
    let (prefix, values) = decoded(&key);
    let none: ChunkKey = Box::new(|_| Vec::new());
    let elements = key
        .iter()
        .position(|&byte| byte == b'/')
        .and_then(|slash| keys::decode(&key[slash + 1..]).ok())
        .unwrap_or_default();
    let raw = |key: Vec<u8>, prefix: String, values: Vec<Value>, value: Vec<u8>| Record {
        prefix,
        tuple: values,
        key,
        version,
        json: String::new(),
        value_size: value.len() as u32,
        head: value,
        chunks: 0,
    };
    // A key whose prefix is not UTF-8 has no chunk keys to read, and the
    // platform's keys hold no layout record.
    if prefix.is_empty() || prefix == doric_sqlite::DORIC {
        return (raw(key, prefix, values, value), none);
    }
    let bundle = prefix.clone();
    let parsed: Option<(String, u32, Vec<u8>, u32, ChunkKey)> = match elements.as_slice() {
        [
            Element::String(kind),
            Element::String(type_id),
            Element::String(id),
        ] if kind == "doc" => {
            DocumentHeader::decode(value.as_slice())
                .ok()
                .and_then(|mut header| {
                    let (type_id, id) = (type_id.clone(), id.clone());
                    let json = record_json(&header, "DocumentHeader").ok()?;
                    let head = std::mem::take(&mut header.chunk);
                    let chunk: ChunkKey =
                        Box::new(move |n| layout::chunk(&bundle, &type_id, &id, n));
                    Some((json, header.value_size, head, header.chunk_count, chunk))
                })
        }
        [
            Element::String(kind),
            Element::String(stream),
            Element::Number(sequence),
        ] if kind == "stream.entry" => {
            StreamEntryHeader::decode(value.as_slice())
                .ok()
                .and_then(|mut header| {
                    let (stream, sequence) = (stream.clone(), *sequence as u32);
                    let json = record_json(&header, "StreamEntryHeader").ok()?;
                    let head = std::mem::take(&mut header.chunk);
                    let chunk: ChunkKey =
                        Box::new(move |n| layout::entry_chunk(&bundle, &stream, sequence, n));
                    Some((json, header.value_size, head, header.chunk_count, chunk))
                })
        }
        [Element::String(kind), Element::String(hash)] if kind == "blob" => {
            BlobHeader::decode(value.as_slice())
                .ok()
                .and_then(|mut header| {
                    let hash = hash.clone();
                    let json = record_json(&header, "BlobHeader").ok()?;
                    let head = std::mem::take(&mut header.chunk);
                    let chunk: ChunkKey = Box::new(move |n| layout::blob_chunk(&bundle, &hash, n));
                    Some((json, header.size, head, header.chunk_count, chunk))
                })
        }
        [Element::String(kind), Element::String(_)] if kind == "type" => {
            only::<TypeDeclaration>(&value, "TypeDeclaration")
        }
        [Element::String(kind), Element::String(_)] if kind == "stream.head" => {
            only::<StreamHead>(&value, "StreamHead")
        }
        [] if values.first() == Some(&string("stream.mark")) => {
            only::<TruncationMark>(&value, "TruncationMark")
        }
        _ => None,
    };
    match parsed {
        Some((json, value_size, head, chunks, chunk)) => (
            Record {
                prefix,
                tuple: values,
                key,
                version,
                json,
                value_size,
                head,
                chunks,
            },
            chunk,
        ),
        None => (raw(key, prefix, values, value), none),
    }
}

/// A layout record answered alone: its `record_json`, `value_size` 0 and no
/// chunk; `None` when `value` does not decode as `M`.
fn only<M: Message + Default>(
    value: &[u8],
    name: &str,
) -> Option<(String, u32, Vec<u8>, u32, ChunkKey)> {
    let record = M::decode(value).ok()?;
    let json = record_json(&record, name).ok()?;
    Some((json, 0, Vec::new(), 0, Box::new(|_| Vec::new())))
}

fn string(text: &str) -> Value {
    Value {
        kind: Some(Kind::StringValue(text.to_owned())),
    }
}
