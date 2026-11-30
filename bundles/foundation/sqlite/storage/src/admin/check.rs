//! `Check` (spec 1536, plan Q6): every key of the store read once, in key
//! order, in one read transaction; each broken invariant of the layout
//! answered as a violation, then the counts per prefix.

use std::{collections::BTreeMap, ops::ControlFlow};

use doric_bundle::ContractError;
use doric_sqlite::{KeyRange, ReadTxn};

use crate::{
    keys::{self, Element},
    v2::{CheckCount, CheckResponse, CheckViolation, check_response::Part},
};

mod records;

/// The keys of one keys-only page of the scan.
const PAGE: usize = 1000;

/// The nine invariants `Check` reports, by their wire names. The list is
/// closed: a state no variant names is no violation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Problem {
    KeyUndecodable,
    WrongPrefix,
    ChunkMissing,
    ValueUndecodable,
    IndexMissing,
    IndexOrphan,
    StreamBehind,
    BlobMismatch,
    SchemaMissing,
}

impl Problem {
    /// The wire name, `CheckViolation.problem`: `key_undecodable`,
    /// `wrong_prefix`, `chunk_missing`, `value_undecodable`,
    /// `index_missing`, `index_orphan`, `stream_behind`, `blob_mismatch` or
    /// `schema_missing`. Pure.
    pub fn name(self) -> &'static str {
        match self {
            Problem::KeyUndecodable => "key_undecodable",
            Problem::WrongPrefix => "wrong_prefix",
            Problem::ChunkMissing => "chunk_missing",
            Problem::ValueUndecodable => "value_undecodable",
            Problem::IndexMissing => "index_missing",
            Problem::IndexOrphan => "index_orphan",
            Problem::StreamBehind => "stream_behind",
            Problem::BlobMismatch => "blob_mismatch",
            Problem::SchemaMissing => "schema_missing",
        }
    }
}

/// Reads every key of the store in `txn` (keys-only pages of 1,000, then
/// point reads in the same transaction) and emits:
/// 1. one `violation` per broken invariant, as it is found, in key order,
///    with the key it is found at, that key's prefix (empty when it has no
///    UTF-8 part before a `/`), the problem's name and a message. A stream
///    behind its entries is reported once.
/// 2. then one `count` per prefix found, in prefix order (`doric` included,
///    with `keys` only), whose `keys` is every key under it and whose
///    `documents`, `entries` and `blobs` count its `doc`, `stream.entry` and
///    `blob` keys.
///
/// Keys under `doric/` are counted and never checked. A store written only
/// through `Commit`, `Import`, `PutBlob` and `Register` has no violation.
/// Schemas decode with [`crate::schema::declarations::pool`] from the bytes
/// read in `txn`, once per scan, so a set of up to 2,097,152 bytes decodes;
/// The engine's cached pools are not read, so a schema damaged after the
/// engine decoded it is seen. It writes nothing. It stops
/// without error when `emit` breaks.
///
/// # Errors
///
/// Only those of [`ReadTxn::get`] and [`ReadTxn::range`], after the parts
/// already emitted. A record that does not decode is a violation, never an
/// error.
pub fn check(
    txn: &mut dyn ReadTxn,
    emit: &mut dyn FnMut(CheckResponse) -> ControlFlow<()>,
) -> Result<(), ContractError> {
    let mut counts: BTreeMap<String, CheckCount> = BTreeMap::new();
    let mut rules = records::Rules::new();
    let mut start = Vec::new();
    loop {
        let range = KeyRange {
            start: start.clone(),
            end: vec![0xFF],
            reverse: false,
            keys_only: true,
        };
        let mut page = Vec::new();
        txn.range(&range, &mut |entry| {
            page.push(entry.key.to_vec());
            if page.len() < PAGE {
                ControlFlow::Continue(())
            } else {
                ControlFlow::Break(())
            }
        })?;
        for key in &page {
            let prefix = prefix_of(key);
            let count = counts.entry(prefix.clone()).or_insert_with(|| CheckCount {
                prefix: prefix.clone(),
                ..CheckCount::default()
            });
            count.keys += 1;
            if prefix == doric_sqlite::DORIC {
                continue;
            }
            match record_of(key).as_deref() {
                Some("doc") => count.documents += 1,
                Some("stream.entry") => count.entries += 1,
                Some("blob") => count.blobs += 1,
                _ => {}
            }
            for (problem, message) in rules.check(txn, key, &prefix)? {
                let violation = CheckViolation {
                    prefix: prefix.clone(),
                    key: key.clone(),
                    problem: problem.name().to_owned(),
                    message,
                };
                if emit(part(Part::Violation(violation))).is_break() {
                    return Ok(());
                }
            }
        }
        match page.last() {
            Some(last) if page.len() == PAGE => start = [last.as_slice(), &[0x00]].concat(),
            _ => break,
        }
    }
    for count in counts.into_values() {
        if emit(part(Part::Count(count))).is_break() {
            return Ok(());
        }
    }
    Ok(())
}

fn part(part: Part) -> CheckResponse {
    CheckResponse { part: Some(part) }
}

/// The bytes of `key` before its first `/` when they are UTF-8; otherwise
/// empty.
fn prefix_of(key: &[u8]) -> String {
    key.iter()
        .position(|&byte| byte == b'/')
        .and_then(|slash| std::str::from_utf8(&key[..slash]).ok())
        .unwrap_or_default()
        .to_owned()
}

/// The first element of `key`'s tuple when it decodes and is a string.
fn record_of(key: &[u8]) -> Option<String> {
    let slash = key.iter().position(|&byte| byte == b'/')?;
    match keys::decode(&key[slash + 1..]).ok()?.into_iter().next()? {
        Element::String(kind) => Some(kind),
        _ => None,
    }
}
