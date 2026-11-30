//! `Import`: the items of one call, checked as they arrive and before any I/O
//! ([`Import::push`], [`Import::finish`]), then written in one write
//! transaction, all or none ([`apply`]).

use std::collections::BTreeSet;

use doric_bundle::ContractError;
use doric_sqlite::{KvEngine, refusal};
use prost_types::Value;
use sha2::{Digest as _, Sha256};

use super::with_details;
use crate::{
    blobs::{self, BLOB_BYTES},
    commit::{APPEND_BYTES, BATCH_BYTES, DOCUMENT_BYTES, ITEMS, PART_BYTES, transaction::detailed},
    layout,
    register::{self, Registration},
    schema::Pools,
    streams::{checked, whole_sequence},
    v2::{ImportRequest, ImportResponse, import_request::Item},
};

mod write;

/// The items of one `Import` call, taken one by one as they arrive. None
/// touches the store. Its limits are `Commit`'s: [`crate::commit::ITEMS`]
/// counted items (every item but `start` and `chunk`) and
/// [`crate::commit::BATCH_BYTES`] bytes of chunks. Per value, the limits are
/// [`crate::commit::DOCUMENT_BYTES`], [`crate::commit::APPEND_BYTES`] and
/// [`crate::blobs::BLOB_BYTES`].
#[derive(Debug, Default)]
pub struct Import {
    /// `start`'s owner, once it has arrived.
    owner: Option<String>,
    /// `start`'s registration, for a non-empty set.
    registration: Option<Registration>,
    /// The records so far, in arrival order.
    records: Vec<Record>,
    /// The streams with a truncation in the call.
    truncated: BTreeSet<String>,
    /// The counted items so far.
    count: usize,
    /// The bytes of the chunks so far.
    bytes: usize,
}

/// A checked call, ready for [`apply`]. Every record in it belongs to its
/// owner, has its key and numbers within their rules, and every blob hashes
/// to its key. It holds `start`, then 0 to `ITEMS` records in arrival order,
/// each with its whole value. Its registration is present exactly when
/// `start`'s `descriptor_set` was non-empty.
#[derive(Debug)]
pub struct Imported {
    owner: String,
    registration: Option<Registration>,
    records: Vec<Record>,
}

/// One record of a call, with its value.
#[derive(Debug)]
enum Record {
    Document {
        type_id: String,
        id: String,
        revision: u32,
        updated_at: String,
        value: Vec<u8>,
    },
    Entry {
        stream: String,
        sequence: u32,
        created_at: String,
        value: Vec<u8>,
    },
    Head {
        stream: String,
        last: u32,
    },
    Truncation {
        stream: String,
        after: u32,
        at: u32,
    },
    Blob {
        hash: String,
        value: Vec<u8>,
    },
}

impl Record {
    /// The record's key, as the details of its errors hold it.
    fn key(&self) -> Vec<(&'static str, Value)> {
        match self {
            Self::Document { type_id, id, .. } => document_key(type_id, id),
            Self::Entry {
                stream, sequence, ..
            } => entry_key(stream, f64::from(*sequence)),
            Self::Head { stream, .. } | Self::Truncation { stream, .. } => {
                vec![("stream", stream.as_str().into())]
            }
            Self::Blob { hash, .. } => vec![("hash", hash.as_str().into())],
        }
    }
}

fn document_key(type_id: &str, id: &str) -> Vec<(&'static str, Value)> {
    vec![("type", type_id.into()), ("id", id.into())]
}

fn entry_key(stream: &str, sequence: f64) -> Vec<(&'static str, Value)> {
    vec![("stream", stream.into()), ("sequence", sequence.into())]
}

/// `result` with `key` merged into its error's details.
fn keyed<T>(result: Result<T, ContractError>, key: &[(&str, Value)]) -> Result<T, ContractError> {
    result.map_err(|error| with_details(error, key))
}

impl Import {
    /// A call with no item yet.
    pub fn new() -> Self {
        Self::default()
    }

    /// Takes the next item (plan Q6, step 1). After an `Err`, the call is
    /// not to be pushed to or finished.
    ///
    /// # Errors
    ///
    /// The first that applies, in this order:
    /// - `invalid_input` for an item with no case;
    /// - `invalid_input` for a first item that is not `start`, and for a
    ///   second `start`;
    /// - `invalid_input` (detail `owner`) for an `owner` that is empty, is
    ///   `doric`, or does not match `^[a-z][a-z0-9-]*$`;
    /// - for a non-empty `descriptor_set`, the errors of
    ///   [`crate::register::prepare_import`]: `limit_exceeded`
    ///   (`descriptorSet`), `invalid_input`, `not_owner`;
    /// - `invalid_input` for a `chunk` that follows no `document`, `entry`
    ///   or `blob` (one right after `start`, a `stream_head` or a
    ///   `truncation` included);
    /// - for a `document`, the errors of [`crate::layout::checked`] with
    ///   the owner; for an `entry`, `stream_head` or `truncation`, the
    ///   errors of [`crate::streams::checked`] with the owner (`invalid_input`,
    ///   `invalid_stream`, `not_owner`);
    /// - `invalid_input` for a `revision` that is not a whole number from 1
    ///   to `u32::MAX`, an entry `sequence` that is not one from 1, a
    ///   `last_sequence`, `after_sequence` or `at_sequence` that is not one
    ///   from 0, and an `after_sequence` above its `at_sequence`;
    /// - `invalid_input` for a second `truncation` of one stream in the call;
    /// - `invalid_input` (detail `hash`) for a `blob` hash that fails
    ///   [`crate::blobs::well_formed`];
    /// - `limit_exceeded` `batch` for the 10,001st counted item;
    /// - for a `chunk`, `limit_exceeded` `document`, `append` or `blob` once
    ///   its value passes its limit, then `limit_exceeded` `batch` once the
    ///   call's chunks pass `BATCH_BYTES`.
    ///
    /// Every error raised by a record's item or chunks carries that record's
    /// key in `details` ([`super::with_details`]): `type` and `id` for a
    /// document, `stream` and `sequence` for an entry, `stream` for a head
    /// or a mark, and `hash` for a blob.
    pub fn push(&mut self, request: ImportRequest) -> Result<(), ContractError> {
        let Some(item) = request.item else {
            return Err(ContractError::new(
                "invalid_input",
                "An Import item has no case set.",
            ));
        };
        let item = match (item, &self.owner) {
            (Item::Start(start), None) => {
                owner_rule(&start.owner)?;
                if !start.descriptor_set.is_empty() {
                    self.registration = Some(register::prepare_import(
                        &start.owner,
                        start.descriptor_set,
                    )?);
                }
                self.owner = Some(start.owner);
                return Ok(());
            }
            (_, None) => {
                return Err(ContractError::new(
                    "invalid_input",
                    "An Import starts with an ImportStart.",
                ));
            }
            (Item::Start(_), Some(_)) => {
                return Err(ContractError::new(
                    "invalid_input",
                    "An Import holds one ImportStart, its first item.",
                ));
            }
            (Item::Chunk(bytes), Some(_)) => return self.chunk(bytes),
            (item, Some(_)) => item,
        };
        self.no_empty_entry()?;
        let record = self.record(item)?;
        let key = record.key();
        keyed(self.count(), &key)?;
        self.records.push(record);
        Ok(())
    }

    /// The record of `item`, a `document`, `entry`, `stream_head`,
    /// `truncation` or `blob`, checked.
    fn record(&mut self, item: Item) -> Result<Record, ContractError> {
        let owner = self.owner.as_deref().unwrap_or_default();
        Ok(match item {
            Item::Document(document) => {
                let key = document_key(&document.r#type, &document.id);
                keyed(layout::checked(owner, &document.r#type, &document.id), &key)?;
                let revision = whole(document.revision)
                    .ok_or_else(|| not_whole("A document's revision", document.revision, &key))?;
                Record::Document {
                    type_id: document.r#type,
                    id: document.id,
                    revision,
                    updated_at: document.updated_at,
                    value: Vec::new(),
                }
            }
            Item::Entry(entry) => {
                let key = entry_key(&entry.stream, entry.sequence);
                keyed(checked(owner, &entry.stream), &key)?;
                let sequence = whole(entry.sequence)
                    .ok_or_else(|| not_whole("An entry's sequence", entry.sequence, &key))?;
                Record::Entry {
                    stream: entry.stream,
                    sequence,
                    created_at: entry.created_at,
                    value: Vec::new(),
                }
            }
            Item::StreamHead(head) => {
                let key = [("stream", head.stream.as_str().into())];
                keyed(checked(owner, &head.stream), &key)?;
                let last = keyed(whole_sequence(head.last_sequence, "lastSequence"), &key)?;
                Record::Head {
                    stream: head.stream,
                    last,
                }
            }
            Item::Truncation(mark) => {
                let key = [("stream", mark.stream.as_str().into())];
                keyed(checked(owner, &mark.stream), &key)?;
                let after = keyed(whole_sequence(mark.after_sequence, "afterSequence"), &key)?;
                let at = keyed(whole_sequence(mark.at_sequence, "atSequence"), &key)?;
                if after > at {
                    return Err(detailed(
                        "invalid_input",
                        format!(
                            "A truncation's afterSequence {after} is above its atSequence {at}."
                        ),
                        [
                            ("stream", mark.stream.as_str().into()),
                            ("afterSequence", f64::from(after).into()),
                            ("atSequence", f64::from(at).into()),
                        ],
                    ));
                }
                if !self.truncated.insert(mark.stream.clone()) {
                    return Err(refusal(
                        "invalid_input",
                        "An Import holds at most one truncation of a stream; send the next one in another call.",
                        "stream",
                        mark.stream.as_str().into(),
                    ));
                }
                Record::Truncation {
                    stream: mark.stream,
                    after,
                    at,
                }
            }
            Item::Blob(blob) => {
                if !blobs::well_formed(&blob.hash) {
                    return Err(refusal(
                        "invalid_input",
                        format!(
                            "A blob hash is sha256: and 64 lowercase hex digits; \"{}\" is not.",
                            blob.hash
                        ),
                        "hash",
                        blob.hash.as_str().into(),
                    ));
                }
                Record::Blob {
                    hash: blob.hash,
                    value: Vec::new(),
                }
            }
            Item::Start(_) | Item::Chunk(_) => unreachable!("handled by push"),
        })
    }

    /// Counts one more item toward [`ITEMS`].
    fn count(&mut self) -> Result<(), ContractError> {
        if self.count >= ITEMS {
            return Err(batch(format!("A batch holds at most {ITEMS} items.")));
        }
        self.count += 1;
        Ok(())
    }

    /// Refuses a call whose last record is an entry with no chunk.
    fn no_empty_entry(&self) -> Result<(), ContractError> {
        match self.records.last() {
            Some(record @ Record::Entry { value, .. }) if value.is_empty() => Err(with_details(
                ContractError::new("invalid_input", "An entry needs at least one chunk."),
                &record.key(),
            )),
            _ => Ok(()),
        }
    }

    /// Adds `bytes` to the value of the last record.
    fn chunk(&mut self, bytes: Vec<u8>) -> Result<(), ContractError> {
        let total = self.bytes;
        let Some(record) = self.records.last_mut() else {
            return Err(no_open_value());
        };
        let key = record.key();
        let (value, limit, name, bound) = match record {
            Record::Document { value, .. } => {
                (value, DOCUMENT_BYTES, "A document's value", "document")
            }
            Record::Entry { value, .. } => (value, APPEND_BYTES, "An event", "append"),
            Record::Blob { value, .. } => (value, BLOB_BYTES, "A blob", "blob"),
            Record::Head { .. } | Record::Truncation { .. } => return Err(no_open_value()),
        };
        if bytes.is_empty() || bytes.len() > PART_BYTES {
            return Err(with_details(
                ContractError::new(
                    "invalid_input",
                    format!(
                        "A chunk holds 1 to {PART_BYTES} bytes; this one holds {}.",
                        bytes.len()
                    ),
                ),
                &key,
            ));
        }
        if value.len() + bytes.len() > limit {
            return Err(with_details(
                refusal(
                    "limit_exceeded",
                    format!("{name} holds at most {limit} bytes."),
                    "limit",
                    bound.into(),
                ),
                &key,
            ));
        }
        if total + bytes.len() > BATCH_BYTES {
            return Err(with_details(
                batch(format!(
                    "A batch's values hold at most {BATCH_BYTES} bytes."
                )),
                &key,
            ));
        }
        value.extend_from_slice(&bytes);
        self.bytes += bytes.len();
        Ok(())
    }

    /// Ends the call (plan Q6, step 2).
    ///
    /// # Errors
    ///
    /// `invalid_input` for a call with no item; then `invalid_input`
    /// (detail `hash`) for the first blob, in arrival order, whose bytes do
    /// not hash to its `hash`. A call of `start` alone is valid: it
    /// registers, or does nothing.
    pub fn finish(self) -> Result<Imported, ContractError> {
        let Some(owner) = self.owner.clone() else {
            return Err(ContractError::new(
                "invalid_input",
                "An Import holds at least its ImportStart.",
            ));
        };
        self.no_empty_entry()?;
        for record in &self.records {
            if let Record::Blob { hash, value } = record {
                let actual = format!("sha256:{}", doric_sqlite::hex(&Sha256::digest(value)));
                if actual != *hash {
                    return Err(refusal(
                        "invalid_input",
                        format!("The blob's bytes do not hash to {hash}."),
                        "hash",
                        hash.as_str().into(),
                    ));
                }
            }
        }
        Ok(Imported {
            owner,
            registration: self.registration,
            records: self.records,
        })
    }
}

/// Refuses an owner that is not a bundle id other than `doric`.
fn owner_rule(owner: &str) -> Result<(), ContractError> {
    let mut bytes = owner.bytes();
    let valid = bytes.next().is_some_and(|first| first.is_ascii_lowercase())
        && bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        && owner != doric_sqlite::DORIC;
    if valid {
        Ok(())
    } else {
        Err(refusal(
            "invalid_input",
            format!("An Import's owner is a bundle id other than doric; \"{owner}\" is not."),
            "owner",
            owner.into(),
        ))
    }
}

/// `value` as a whole number from 1 to `u32::MAX`.
fn whole(value: f64) -> Option<u32> {
    // A whole number within the range converts exactly.
    (value.fract() == 0.0 && (1.0..=f64::from(u32::MAX)).contains(&value)).then_some(value as u32)
}

/// `invalid_input` with `key` for `what`, `value`, that is not [`whole`].
fn not_whole(what: &str, value: f64, key: &[(&str, Value)]) -> ContractError {
    let message = format!(
        "{what} is a whole number from 1 to {}; {value} is not.",
        u32::MAX
    );
    with_details(ContractError::new("invalid_input", message), key)
}

/// `limit_exceeded` (`details.limit` `"batch"`) with `message`.
fn batch(message: String) -> ContractError {
    refusal("limit_exceeded", message, "limit", "batch".into())
}

/// The refusal of a chunk that follows no document, entry or blob.
fn no_open_value() -> ContractError {
    ContractError::new(
        "invalid_input",
        "A chunk must follow a document, an entry or a blob.",
    )
}

/// Writes `imported` in one write transaction of `engine`'s writer (plan Q3,
/// Q6 step 3, Q7). First comes the registration when it is present, as
/// `Register` writes it, without the generation rule and with the backfill
/// of any changed index. Then each record in arrival order, under the
/// owner's prefix:
/// - a document with the given revision and `updatedAt`, its chunks, and
///   the index keys of its stored declaration;
/// - an entry with the given sequence and `createdAt`;
/// - a head with the given `lastSequence`;
/// - a mark keyed by the transaction's position;
/// - a blob, unless its header exists already.
///
/// Every read sees the transaction's earlier writes, so a declaration
/// registered by the call's `start`, and a head sent before an entry, both
/// count. A later document of the same type and id replaces an earlier one.
/// Nothing reaches `Watch`, and the per-bundle generation memory
/// (`Registrations`) stays as it is. Answers the count of each kind of
/// record.
///
/// # Errors
///
/// The first error, in item order, rolls the whole call back, and nothing is
/// written:
/// - the errors of `register::write` (`unique_conflict`, `limit_exceeded`
///   `rebuild`, …);
/// - `unknown_type` for a document of a type with no stored declaration;
/// - the errors of the index keys: `invalid_input` (the value does not
///   decode), `invalid_index_value`, `limit_exceeded` `indexKey`;
/// - `unique_conflict` (details `{type, index, id}`) for a unique key
///   another document holds;
/// - `invalid_input` (details `{stream, sequence, lastSequence}`) for an
///   entry above its stream's `lastSequence`;
/// - `internal` for a stored record that does not decode, and the errors of
///   [`KvEngine::write`].
///
/// A record's error carries its key, as in [`Import::push`].
pub async fn apply<E: KvEngine>(
    engine: &E,
    pools: &Pools,
    imported: Imported,
) -> Result<ImportResponse, ContractError> {
    let pools = pools.clone();
    let (response, _) = engine
        .write(move |txn| write::write(txn, &pools, &imported))
        .await?;
    Ok(response)
}
