//! `Inspect`: one scope read in one read transaction ([`check`], then
//! [`inspect`]), each key answered as an item, then its value in chunks: one
//! document, a stream's entries, the keys of a bundle's tuple prefix
//! (`tuples`), or the keys of a byte range (`raw`).

use std::{ops::ControlFlow, sync::LazyLock};

use doric_bundle::ContractError;
use doric_sqlite::{KeyRange, ReadTxn, refusal};
use prost::Message;
use prost_reflect::{DescriptorPool, DynamicMessage, SerializeOptions};
use prost_types::{Value, value::Kind};

use crate::{
    commit::transaction::internal,
    keys::Element,
    layout::{self, StreamEntryHeader},
    streams::{checked, decoded},
    v2::{
        InspectItem, InspectRequest, InspectResponse, inspect_request::Scope as Asked,
        inspect_response::Part,
    },
};

/// The most entries or keys of one `entries`, `tuples` or `raw` scope.
const LIMIT: u32 = 1000;
/// The most bytes of one `chunk` part.
const PART_BYTES: usize = 1_048_576;

/// A checked `Inspect` scope. `bundle` is the namespace of the type id (the
/// part before its first `.` or `/`) or the stream's owner (the part before
/// its first `.`), and every id in it is within the rules of "Keys" and
/// "Streams".
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    /// One document of `bundle`.
    Document {
        bundle: String,
        type_id: String,
        id: String,
    },
    /// Up to `limit` (1 to 1000) entries of `stream` with a sequence above
    /// `after`.
    Entries {
        bundle: String,
        stream: String,
        after: u32,
        limit: u32,
    },
    /// Up to `limit` (1 to 1000) keys of `[start, end)`, whatever their
    /// prefix: a `tuples` scope (its range as in `InspectTuples`) or a `raw`
    /// one (its `start` and `end` as given). `start >= end` holds no key.
    Keys {
        start: Vec<u8>,
        end: Vec<u8>,
        limit: u32,
    },
}

/// Checks `request` before any I/O. Pure.
///
/// # Errors
///
/// - `invalid_input`, `An Inspect request names a scope.`, for an unset
///   scope;
/// - for `document`, the errors of [`crate::layout::checked`] with the type's
///   namespace as owner (`invalid_input` for a type id of 0 or more than 128
///   bytes, or an id over 512 bytes);
/// - for `entries`, the errors of [`crate::streams::checked`] with the
///   stream's owner (`invalid_input` for more than 512 bytes,
///   `invalid_stream` for the form), then the limit's errors;
/// - `tuples`, in this order:
///   - `invalid_input` with `details.bundle` for a `bundle` that is neither
///     `doric` nor `^[a-z][a-z0-9-]*$` (empty included);
///   - `invalid_input` with `details.tuple`, the element's index, for an
///     element that is a struct, a list, an unset kind or a non-finite number,
///     or that [`crate::keys::encode`] refuses;
///   - the limit's errors;
/// - `raw`: the limit's errors only;
/// - the limit's errors (shared by `entries`, `tuples` and `raw`):
///   `invalid_input`, `An Inspect limit is 1 to 1000; 0 is not.`, for 0, and
///   `limit_exceeded`, `details.limit` `"rangeLimit"`, `An Inspect limit is
///   at most 1000; <n> is not.`, above 1000.
///
/// An `after` outside a `tuples` range, and a `raw` range with
/// `start >= end`, are never errors.
pub fn check(request: &InspectRequest) -> Result<Scope, ContractError> {
    match &request.scope {
        None => Err(ContractError::new(
            "invalid_input",
            "An Inspect request names a scope.",
        )),
        Some(Asked::Tuples(tuples)) => keys::checked_tuples(tuples),
        Some(Asked::Raw(raw)) => keys::checked_raw(raw),
        Some(Asked::Document(document)) => {
            let bundle = document.r#type.split(['.', '/']).next().unwrap_or_default();
            layout::checked(bundle, &document.r#type, &document.id)?;
            not_the_platform(bundle, "type", &document.r#type)?;
            Ok(Scope::Document {
                bundle: bundle.to_owned(),
                type_id: document.r#type.clone(),
                id: document.id.clone(),
            })
        }
        Some(Asked::Entries(entries)) => {
            let bundle = entries.stream.split('.').next().unwrap_or_default();
            checked(bundle, &entries.stream)?;
            not_the_platform(bundle, "stream", &entries.stream)?;
            Ok(Scope::Entries {
                bundle: bundle.to_owned(),
                stream: entries.stream.clone(),
                after: entries.after_sequence,
                limit: limit(entries.limit)?,
            })
        }
    }
}

/// The `limit` of `entries`, `tuples` and `raw`, checked: the limit's errors
/// of [`check`]. Pure.
fn limit(limit: u32) -> Result<u32, ContractError> {
    if limit == 0 {
        return Err(ContractError::new(
            "invalid_input",
            "An Inspect limit is 1 to 1000; 0 is not.",
        ));
    }
    if limit > LIMIT {
        return Err(refusal(
            "limit_exceeded",
            format!("An Inspect limit is at most {LIMIT}; {limit} is not."),
            "limit",
            "rangeLimit".into(),
        ));
    }
    Ok(limit)
}

/// Refuses a scope of the namespace `doric`, which has no prefix.
fn not_the_platform(bundle: &str, field: &str, id: &str) -> Result<(), ContractError> {
    if bundle == doric_sqlite::DORIC {
        return Err(refusal(
            "invalid_input",
            format!("Inspect reads a bundle's prefix; \"{id}\" is of doric, which has none."),
            field,
            id.into(),
        ));
    }
    Ok(())
}

/// Reads `scope` in `txn` and emits, per record, one `item` followed by its
/// value in chunks of 1 to 1,048,576 bytes, whose concatenation is the
/// value. An empty value has no chunks. It stops without error when `emit`
/// breaks.
/// - `Document`: one item for the stored document, nothing when it is
///   absent.
/// - `Entries`: one item per stored entry of the stream with a sequence in
///   `after + 1 ..`, in sequence order, at most `limit`. A sequence the
///   stream does not hold (truncated, or past its head) has no item, and a
///   read past the head is not an error.
/// - `Keys`: one item per stored key of `[start, end)`, in key order, at most
///   `limit`, all from `txn`. Its item and value depend on the key (plan Q3):
///   - `prefix`: the bytes before the first `/` when they are UTF-8, else
///     empty;
///   - `tuple`: the rest, decoded; for `("stream.mark", stream) ‖ P`,
///     `["stream.mark", stream, P]`; empty when it does not decode;
///   - a `("doc", type, id)`, `("stream.entry", stream, seq)` or
///     `("blob", hash)` header that decodes: `record_json` without `chunk`,
///     `value_size` and value as for `Document` (the value joined from the
///     header's `chunk` and its chunk records);
///   - a `("type", type)`, `("stream.head", stream)` or mark record that
///     decodes: its `TypeDeclaration`, `StreamHead` or `TruncationMark` in
///     `record_json`, `value_size` 0, and no chunk;
///   - any other key, or a header or record that does not decode: an empty
///     `record_json`, and the raw value as `value_size` and chunks of at most
///     1,048,576 bytes.
///
/// Each `Document` and `Entries` item holds:
/// - `key`: the header's whole key (`layout::document` / `layout::entry`);
/// - `prefix`: `bundle`;
/// - `tuple`: the key after `<bundle>/`, decoded with [`crate::keys::decode`]
///   (null, bool, number and string `google.protobuf.Value`s), e.g.
///   `["doc", type, id]`;
/// - `version`: the header record's version;
/// - `record_json`: the header (`DocumentHeader` / `StreamEntryHeader`) in
///   protobuf's JSON mapping over [`crate::DESCRIPTORS`], with JSON names,
///   bytes in padded standard base64, every field written even at its
///   default, and no `chunk` key;
/// - `value_size`: the header's `value_size`.
///
/// The value is the header's `chunk` followed by its chunk records.
///
/// # Errors
///
/// `internal` for a stored header that does not decode, a missing chunk
/// record, or chunks whose sizes do not sum to `value_size`, after the
/// items already emitted; the errors of [`ReadTxn::get`] and
/// [`ReadTxn::range`]. For `Keys`, `internal` for a missing chunk record or
/// chunks whose sizes do not sum to the header's size, after that record's
/// item and the items before it.
pub fn inspect(
    txn: &mut dyn ReadTxn,
    scope: &Scope,
    emit: &mut dyn FnMut(InspectResponse) -> ControlFlow<()>,
) -> Result<(), ContractError> {
    match scope {
        Scope::Document {
            bundle,
            type_id,
            id,
        } => {
            let key = layout::document(bundle, type_id, id);
            let Some((value, version)) = txn.get(&key)? else {
                return Ok(());
            };
            let mut header = crate::documents::decode_header(&value)?;
            let head = std::mem::take(&mut header.chunk);
            let record = Record {
                prefix: bundle.clone(),
                tuple: tuple(&key[bundle.len() + 1..]),
                key,
                version,
                json: record_json(&header, "DocumentHeader")?,
                value_size: header.value_size,
                head,
                chunks: header.chunk_count,
            };
            // The one record is the whole scope, so a break ends it either way.
            record
                .emit(txn, emit, &|n| layout::chunk(bundle, type_id, id, n))
                .map(|_| ())
        }
        Scope::Entries {
            bundle,
            stream,
            after,
            limit,
        } => {
            let Some(first) = after.checked_add(1) else {
                return Ok(());
            };
            let range = KeyRange {
                keys_only: true,
                ..layout::entries_from(bundle, "stream.entry", stream, first)
            };
            let mut found = Vec::new();
            txn.range(&range, &mut |entry| {
                found.push(entry.key.to_vec());
                if found.len() < *limit as usize {
                    ControlFlow::Continue(())
                } else {
                    ControlFlow::Break(())
                }
            })?;
            for key in found {
                let sequence = match crate::keys::decode(&key[bundle.len() + 1..])?.last() {
                    // The sequence of a key of this stream's entries is a u32.
                    Some(&Element::Number(sequence)) => sequence as u32,
                    _ => {
                        return Err(internal(
                            "A stored stream entry key has no sequence.".into(),
                        ));
                    }
                };
                let Some((value, version)) = txn.get(&key)? else {
                    return Err(internal("A stored stream entry is missing.".into()));
                };
                let mut header = decoded::<StreamEntryHeader>(&value, "entry")?;
                let head = std::mem::take(&mut header.chunk);
                let record = Record {
                    prefix: bundle.clone(),
                    tuple: tuple(&key[bundle.len() + 1..]),
                    key,
                    version,
                    json: record_json(&header, "StreamEntryHeader")?,
                    value_size: header.value_size,
                    head,
                    chunks: header.chunk_count,
                };
                let chunk = |n| layout::entry_chunk(bundle, stream, sequence, n);
                if record.emit(txn, emit, &chunk)?.is_break() {
                    return Ok(());
                }
            }
            Ok(())
        }
        Scope::Keys { start, end, limit } => keys::emit_range(txn, start, end, *limit, emit),
    }
}

mod keys;

/// One record to emit: its item's fields and where its value is.
struct Record {
    /// The item's prefix.
    prefix: String,
    /// The item's decoded tuple.
    tuple: Vec<Value>,
    key: Vec<u8>,
    version: f64,
    json: String,
    value_size: u32,
    /// The header's `chunk`; for a raw value, the whole value.
    head: Vec<u8>,
    /// The header's `chunk_count`; 0 for a raw value.
    chunks: u32,
}

impl Record {
    /// Emits the item, then the value: `head`, then the chunk records
    /// `chunk(1..=chunks)`, each in parts of at most 1 MiB.
    fn emit(
        self,
        txn: &mut dyn ReadTxn,
        emit: &mut dyn FnMut(InspectResponse) -> ControlFlow<()>,
        chunk: &dyn Fn(u32) -> Vec<u8>,
    ) -> Result<ControlFlow<()>, ContractError> {
        let item = InspectItem {
            tuple: self.tuple,
            prefix: self.prefix,
            key: self.key,
            version: self.version,
            record_json: self.json,
            value_size: self.value_size,
        };
        if emit(part(Part::Item(item))).is_break() {
            return Ok(ControlFlow::Break(()));
        }
        let mut size = 0;
        let mut bytes = self.head;
        for n in 0..=self.chunks {
            if n > 0 {
                let Some((value, _)) = txn.get(&chunk(n))? else {
                    return Err(internal(format!(
                        "The chunk {n} of a stored record is missing."
                    )));
                };
                bytes = value;
            }
            size += bytes.len();
            for piece in bytes.chunks(PART_BYTES) {
                if emit(part(Part::Chunk(piece.to_vec()))).is_break() {
                    return Ok(ControlFlow::Break(()));
                }
            }
        }
        if size != self.value_size as usize {
            return Err(internal(format!(
                "A stored record's chunks hold {size} bytes, not its value_size {}.",
                self.value_size
            )));
        }
        Ok(ControlFlow::Continue(()))
    }
}

fn part(part: Part) -> InspectResponse {
    InspectResponse { part: Some(part) }
}

/// The decoded tuple of `key`, a key without its prefix; empty when it does
/// not decode.
fn tuple(key: &[u8]) -> Vec<Value> {
    let elements = crate::keys::decode(key).unwrap_or_default();
    elements
        .into_iter()
        .map(|element| Value {
            kind: Some(match element {
                Element::Null => Kind::NullValue(0),
                Element::Bool(value) => Kind::BoolValue(value),
                Element::Number(value) => Kind::NumberValue(value),
                Element::String(value) => Kind::StringValue(value),
            }),
        })
        .collect()
}

/// The pool of [`crate::DESCRIPTORS`], decoded once.
static POOL: LazyLock<DescriptorPool> = LazyLock::new(|| {
    DescriptorPool::decode(crate::DESCRIPTORS).expect("the embedded layout descriptors decode")
});

/// `header`, the layout record `doric.storage.layout.v1.<name>` with its
/// `chunk` cleared, in protobuf's JSON mapping without the `chunk` key.
fn record_json<M: Message>(header: &M, name: &str) -> Result<String, ContractError> {
    let full = format!("doric.storage.layout.v1.{name}");
    let descriptor = POOL
        .get_message_by_name(&full)
        .ok_or_else(|| internal(format!("The layout descriptors have no message {full}.")))?;
    let message = DynamicMessage::decode(descriptor, header.encode_to_vec().as_slice())
        .map_err(|error| internal(format!("A stored {name} does not decode: {error}.")))?;
    let options = SerializeOptions::new().skip_default_fields(false);
    let mut json = message
        .serialize_with_options(serde_json::value::Serializer, &options)
        .map_err(|error| internal(format!("A stored {name} has no JSON form: {error}.")))?;
    if let serde_json::Value::Object(fields) = &mut json {
        fields.remove("chunk");
    }
    Ok(json.to_string())
}
