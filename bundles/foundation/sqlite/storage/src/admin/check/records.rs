//! The per-record rules of `Check` (plan Q6): what each key of a bundle's
//! prefix must hold, read with point reads in the scan's transaction.

use std::{collections::BTreeMap, sync::Arc};

use doric_bundle::ContractError;
use doric_sqlite::ReadTxn;
use prost::Message;
use prost_reflect::{DescriptorPool, DynamicMessage};
use sha2::{Digest as _, Sha256};

use super::Problem;
use crate::{
    keys::{self, Element},
    layout::{
        self, BlobHeader, DocumentHeader, StreamEntryHeader, StreamHead, TruncationMark,
        TypeDeclaration,
    },
    schema,
};

/// The violations found at one key: each problem with its message.
type Found = Vec<(Problem, String)>;

/// The rules, with what the scan has read so far: the declarations and the
/// schemas of each prefix, and the stream whose entries it is reading.
pub(super) struct Rules {
    /// `(prefix, type)`: the declaration, `None` when absent or undecodable.
    declarations: BTreeMap<(String, String), Option<TypeDeclaration>>,
    /// `(prefix, hash)`: the schema's pool, `None` when absent or undecodable.
    schemas: BTreeMap<(String, String), Option<Arc<DescriptorPool>>>,
    /// The stream of the last entry read.
    stream: Option<Stream>,
}

/// A stream whose entries the scan is reading.
struct Stream {
    prefix: String,
    stream: String,
    /// The head's `lastSequence`; `None` when there is no head.
    last: Option<u32>,
    /// Whether `stream_behind` was reported for it.
    reported: bool,
}

impl Rules {
    pub(super) fn new() -> Self {
        Self {
            declarations: BTreeMap::new(),
            schemas: BTreeMap::new(),
            stream: None,
        }
    }

    /// The violations at `key`, a key of `prefix` (not `doric`).
    ///
    /// # Errors
    ///
    /// Those of the reads only.
    pub(super) fn check(
        &mut self,
        txn: &mut dyn ReadTxn,
        key: &[u8],
        prefix: &str,
    ) -> Result<Found, ContractError> {
        let slash = key.iter().position(|&byte| byte == b'/');
        let Some(slash) = slash.filter(|_| !prefix.is_empty()) else {
            return Ok(one(
                Problem::KeyUndecodable,
                "The key has no UTF-8 prefix before a `/`.",
            ));
        };
        let rest = &key[slash + 1..];
        let Some((value, _)) = txn.get(key)? else {
            return Ok(Vec::new());
        };
        let Ok(tuple) = keys::decode(rest) else {
            return Ok(match layout::mark_of(rest) {
                Some((stream, _)) => {
                    stream_record::<TruncationMark>(prefix, &stream, &value, "mark")
                }
                None => one(Problem::KeyUndecodable, "The key's tuple does not decode."),
            });
        };
        let kind = match tuple.first() {
            Some(Element::String(kind)) => kind.as_str(),
            _ => "",
        };
        let fields = tuple.get(1..).unwrap_or_default();
        use Element::{Number as N, String as S};
        match (kind, fields) {
            ("doc", [S(type_id), S(id)]) => self.document(txn, prefix, type_id, id, &value),
            ("doc.chunk", [S(type_id), S(_), N(_)]) => Ok(type_owner(prefix, type_id)),
            ("type", [S(type_id)]) => self.declaration(txn, prefix, type_id, &value),
            ("idx", [S(type_id), S(name), ..]) => {
                self.index(txn, prefix, (type_id, name), (&tuple, rest), &value)
            }
            ("schema", [S(_)]) | ("schema.current", []) | ("blob.chunk", [S(_), N(_)]) => {
                Ok(Vec::new())
            }
            ("stream.head", [S(stream)]) => {
                Ok(stream_record::<StreamHead>(prefix, stream, &value, "head"))
            }
            ("stream.entry", [S(stream), N(sequence)]) => {
                self.entry(txn, prefix, stream, *sequence as u32, &value)
            }
            ("stream.chunk", [S(stream), N(_), N(_)]) => Ok(stream_owner(prefix, stream)),
            ("blob", [S(hash)]) => blob(txn, prefix, hash, &value),
            _ => Ok(one(
                Problem::KeyUndecodable,
                "The key's tuple names no record of the layout.",
            )),
        }
    }

    /// A document's header: its chunks, its value and its index keys.
    fn document(
        &mut self,
        txn: &mut dyn ReadTxn,
        prefix: &str,
        type_id: &str,
        id: &str,
        value: &[u8],
    ) -> Result<Found, ContractError> {
        let mut found = type_owner(prefix, type_id);
        let document = format!("The document \"{type_id}\" \"{id}\"");
        let Ok(mut header) = DocumentHeader::decode(value) else {
            let message = format!("{document}'s header does not decode.");
            found.push((Problem::ValueUndecodable, message));
            return Ok(found);
        };
        let declaration = self.declared(txn, prefix, type_id)?;
        let mut bytes = Vec::new();
        let complete = chunks(
            txn,
            std::mem::take(&mut header.chunk),
            (header.chunk_count, header.value_size),
            &|n| layout::chunk(prefix, type_id, id, n),
            &mut |part| bytes.extend_from_slice(part),
        )?;
        if !complete {
            let message = format!("{document} misses chunks of its value.");
            found.push((Problem::ChunkMissing, message));
        } else if !self.decodes(txn, prefix, declaration.as_ref(), &bytes)? {
            let message = format!("{document}'s value does not decode.");
            found.push((Problem::ValueUndecodable, message));
        }
        for index_key in &header.index_keys {
            let names_it = match txn.get(&layout::prefixed(prefix, index_key))? {
                None => false,
                Some((stored, _)) => {
                    let tuple = keys::decode(index_key).unwrap_or_default();
                    let unique = match tuple.get(2) {
                        Some(Element::String(name)) => declaration
                            .as_ref()
                            .and_then(|declaration| {
                                declaration.indexes.iter().find(|index| &index.name == name)
                            })
                            .map(|index| index.unique),
                        _ => None,
                    };
                    match unique {
                        Some(true) => stored == id.as_bytes(),
                        Some(false) => tuple.last() == Some(&Element::String(id.to_owned())),
                        None => true,
                    }
                }
            };
            if !names_it {
                let message = format!("{document} lists an index key that is absent.");
                found.push((Problem::IndexMissing, message));
                break;
            }
        }
        Ok(found)
    }

    /// Whether `bytes` decode as the declaration's message with its schema.
    fn decodes(
        &mut self,
        txn: &mut dyn ReadTxn,
        prefix: &str,
        declaration: Option<&TypeDeclaration>,
        bytes: &[u8],
    ) -> Result<bool, ContractError> {
        let Some(declaration) = declaration else {
            return Ok(false);
        };
        let Some(pool) = self.schema(txn, prefix, &declaration.schema)? else {
            return Ok(false);
        };
        Ok(pool
            .get_message_by_name(&declaration.message_type)
            .is_some_and(|message| DynamicMessage::decode(message, bytes).is_ok()))
    }

    /// A type's declaration: it decodes, and its schema holds its message.
    fn declaration(
        &mut self,
        txn: &mut dyn ReadTxn,
        prefix: &str,
        type_id: &str,
        value: &[u8],
    ) -> Result<Found, ContractError> {
        let mut found = type_owner(prefix, type_id);
        let Ok(declaration) = TypeDeclaration::decode(value) else {
            found.push((
                Problem::ValueUndecodable,
                format!("The declaration of \"{type_id}\" does not decode."),
            ));
            return Ok(found);
        };
        let holds = self
            .schema(txn, prefix, &declaration.schema)?
            .is_some_and(|pool| {
                pool.get_message_by_name(&declaration.message_type)
                    .is_some()
            });
        if !holds {
            found.push((
                Problem::SchemaMissing,
                format!(
                    "The schema {} of \"{type_id}\" is absent, does not decode, or lacks {}.",
                    declaration.schema, declaration.message_type
                ),
            ));
        }
        Ok(found)
    }

    /// An index entry: its index is declared, and its document lists it.
    fn index(
        &mut self,
        txn: &mut dyn ReadTxn,
        prefix: &str,
        (type_id, name): (&str, &str),
        (tuple, rest): (&[Element], &[u8]),
        value: &[u8],
    ) -> Result<Found, ContractError> {
        let mut found = type_owner(prefix, type_id);
        let declaration = self.declared(txn, prefix, type_id)?;
        let index = declaration
            .as_ref()
            .and_then(|declaration| declaration.indexes.iter().find(|index| index.name == name));
        let Some(index) = index else {
            found.push((
                Problem::IndexOrphan,
                format!("The index entry names \"{name}\", which \"{type_id}\" does not declare."),
            ));
            return Ok(found);
        };
        let id = if index.unique {
            String::from_utf8(value.to_vec()).ok()
        } else {
            match tuple.last() {
                Some(Element::String(id)) if tuple.len() > 3 => Some(id.clone()),
                _ => None,
            }
        };
        let listed = match id {
            None => false,
            Some(id) => match txn.get(&layout::document(prefix, type_id, &id))? {
                None => false,
                // A header that does not decode is reported at the document.
                Some((header, _)) => DocumentHeader::decode(header.as_slice())
                    .map_or(true, |header| {
                        header.index_keys.iter().any(|key| key == rest)
                    }),
            },
        };
        if !listed {
            found.push((
                Problem::IndexOrphan,
                format!(
                    "The index entry of \"{name}\" of \"{type_id}\" has no document that lists it."
                ),
            ));
        }
        Ok(found)
    }

    /// A stream entry's header: its chunks, and the head above it.
    fn entry(
        &mut self,
        txn: &mut dyn ReadTxn,
        prefix: &str,
        stream: &str,
        sequence: u32,
        value: &[u8],
    ) -> Result<Found, ContractError> {
        let mut found = stream_owner(prefix, stream);
        match StreamEntryHeader::decode(value) {
            Err(_) => found.push((
                Problem::ValueUndecodable,
                format!("The entry {sequence} of \"{stream}\" does not decode."),
            )),
            Ok(mut header) => {
                let complete = chunks(
                    txn,
                    std::mem::take(&mut header.chunk),
                    (header.chunk_count, header.value_size),
                    &|n| layout::entry_chunk(prefix, stream, sequence, n),
                    &mut |_| {},
                )?;
                if !complete {
                    found.push((
                        Problem::ChunkMissing,
                        format!("The entry {sequence} of \"{stream}\" misses chunks of its value."),
                    ));
                }
            }
        }
        let same = self
            .stream
            .as_ref()
            .is_some_and(|known| known.prefix == prefix && known.stream == stream);
        if !same {
            // A head that does not decode is reported at the head.
            let last = txn.get(&layout::head(prefix, stream))?.map(|(head, _)| {
                StreamHead::decode(head.as_slice()).map_or(u32::MAX, |head| head.last_sequence)
            });
            self.stream = Some(Stream {
                prefix: prefix.to_owned(),
                stream: stream.to_owned(),
                last,
                reported: false,
            });
        }
        if let Some(known) = self.stream.as_mut()
            && !known.reported
            && known.last.is_none_or(|last| last < sequence)
        {
            known.reported = true;
            found.push((
                Problem::StreamBehind,
                format!("The stream \"{stream}\" holds the entry {sequence} past its head."),
            ));
        }
        Ok(found)
    }

    /// The declaration of `type_id` under `prefix`, read once per check.
    fn declared(
        &mut self,
        txn: &mut dyn ReadTxn,
        prefix: &str,
        type_id: &str,
    ) -> Result<Option<TypeDeclaration>, ContractError> {
        let cached = (prefix.to_owned(), type_id.to_owned());
        if let Some(declaration) = self.declarations.get(&cached) {
            return Ok(declaration.clone());
        }
        let declaration = txn
            .get(&layout::declaration(prefix, type_id))?
            .and_then(|(value, _)| TypeDeclaration::decode(value.as_slice()).ok());
        self.declarations.insert(cached, declaration.clone());
        Ok(declaration)
    }

    /// The pool of the schema `hash` under `prefix`, read and decoded once
    /// per check from the bytes stored now, never from a cache shared with
    /// other reads: a record damaged after another read decoded it is seen.
    fn schema(
        &mut self,
        txn: &mut dyn ReadTxn,
        prefix: &str,
        hash: &str,
    ) -> Result<Option<Arc<DescriptorPool>>, ContractError> {
        let cached = (prefix.to_owned(), hash.to_owned());
        if let Some(pool) = self.schemas.get(&cached) {
            return Ok(pool.clone());
        }
        let pool = match txn.get(&layout::schema(prefix, hash))? {
            None => None,
            Some((bytes, _)) => schema::pool(&bytes).ok().map(Arc::new),
        };
        self.schemas.insert(cached, pool.clone());
        Ok(pool)
    }
}

/// A blob's header: its chunks, and the hash of its bytes.
fn blob(
    txn: &mut dyn ReadTxn,
    prefix: &str,
    hash: &str,
    value: &[u8],
) -> Result<Found, ContractError> {
    let Ok(mut header) = BlobHeader::decode(value) else {
        let message = format!("The header of the blob {hash} does not decode.");
        return Ok(one(Problem::ValueUndecodable, message));
    };
    let mut sha256 = Sha256::new();
    let complete = chunks(
        txn,
        std::mem::take(&mut header.chunk),
        (header.chunk_count, header.size),
        &|n| layout::blob_chunk(prefix, hash, n),
        &mut |part| sha256.update(part),
    )?;
    if !complete {
        let message = format!("The blob {hash} misses chunks of its bytes.");
        return Ok(one(Problem::ChunkMissing, message));
    }
    let actual = format!("sha256:{}", doric_sqlite::hex(&sha256.finalize()));
    if actual != hash {
        let message = format!("The bytes of the blob {hash} hash to {actual}.");
        return Ok(one(Problem::BlobMismatch, message));
    }
    Ok(Vec::new())
}

/// A stream's head or mark: its stream's owner, and its record `M`.
fn stream_record<M: Message + Default>(
    prefix: &str,
    stream: &str,
    value: &[u8],
    what: &str,
) -> Found {
    let mut found = stream_owner(prefix, stream);
    if M::decode(value).is_err() {
        let message = format!("A {what} of the stream \"{stream}\" does not decode.");
        found.push((Problem::ValueUndecodable, message));
    }
    found
}

/// Feeds `head` and then the chunk records `chunk(1..=count)` to `sink`, and
/// answers whether every record is present and their sizes sum to `size`.
fn chunks(
    txn: &mut dyn ReadTxn,
    head: Vec<u8>,
    (count, size): (u32, u32),
    chunk: &dyn Fn(u32) -> Vec<u8>,
    sink: &mut dyn FnMut(&[u8]),
) -> Result<bool, ContractError> {
    let mut total = head.len();
    sink(&head);
    for n in 1..=count {
        let Some((bytes, _)) = txn.get(&chunk(n))? else {
            return Ok(false);
        };
        total += bytes.len();
        sink(&bytes);
    }
    Ok(total == size as usize)
}

/// `wrong_prefix` when the namespace of `type_id` is not `prefix`.
fn type_owner(prefix: &str, type_id: &str) -> Found {
    owner(
        prefix,
        type_id.split(['.', '/']).next().unwrap_or_default(),
        type_id,
    )
}

/// `wrong_prefix` when the owner of `stream` is not `prefix`.
fn stream_owner(prefix: &str, stream: &str) -> Found {
    owner(prefix, stream.split('.').next().unwrap_or_default(), stream)
}

fn owner(prefix: &str, owner: &str, id: &str) -> Found {
    if owner == prefix {
        return Vec::new();
    }
    one(
        Problem::WrongPrefix,
        format!("\"{id}\" belongs to the prefix {owner}, not {prefix}."),
    )
}

/// The one violation `problem` with `message`.
fn one(problem: Problem, message: impl Into<String>) -> Found {
    vec![(problem, message.into())]
}
