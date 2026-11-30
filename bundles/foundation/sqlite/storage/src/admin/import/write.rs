//! [`super::apply`]'s write transaction: the registration, then each record
//! of the call in arrival order.

use std::collections::BTreeMap;

use doric_bundle::ContractError;
use doric_sqlite::WriteTxn;
use prost::Message as _;

use super::{Imported, Record, keyed};
use crate::{
    blobs,
    commit::{
        streams::store_entry,
        transaction::{declared, detailed, index_keys, store_document},
    },
    documents::stored_header,
    layout::{self, StreamHead, TruncationMark},
    register,
    schema::Pools,
    streams::last_sequence,
    v2::ImportResponse,
};

/// [`super::apply`]'s transaction.
pub(super) fn write(
    txn: &mut dyn WriteTxn,
    pools: &Pools,
    imported: &Imported,
) -> Result<ImportResponse, ContractError> {
    if let Some(registration) = &imported.registration {
        register::write(txn, registration)?;
    }
    let owner = imported.owner.as_str();
    let mut declarations = BTreeMap::new();
    let mut response = ImportResponse::default();
    for record in &imported.records {
        keyed(
            write_record(txn, pools, &mut declarations, owner, record),
            &record.key(),
        )?;
        let count = match record {
            Record::Document { .. } => &mut response.documents,
            Record::Entry { .. } => &mut response.entries,
            Record::Head { .. } => &mut response.stream_heads,
            Record::Truncation { .. } => &mut response.truncations,
            Record::Blob { .. } => &mut response.blobs,
        };
        *count += 1;
    }
    Ok(response)
}

/// Writes `record` of `owner` in `txn`.
fn write_record(
    txn: &mut dyn WriteTxn,
    pools: &Pools,
    declarations: &mut BTreeMap<String, layout::TypeDeclaration>,
    owner: &str,
    record: &Record,
) -> Result<(), ContractError> {
    match record {
        Record::Document {
            type_id,
            id,
            revision,
            updated_at,
            value,
        } => {
            let put = (type_id.as_str(), id.as_str(), value.as_slice());
            let declaration = declared(txn, declarations, owner, type_id)?;
            let keys = index_keys(txn, pools, owner, &declaration, put)?;
            let old = stored_header(txn, owner, type_id, id)?;
            store_document(txn, owner, put, &keys, old, *revision, updated_at)
        }
        Record::Entry {
            stream,
            sequence,
            created_at,
            value,
        } => {
            let last = last_sequence(txn, &layout::head(owner, stream))?;
            if *sequence > last {
                return Err(detailed(
                    "invalid_input",
                    format!(
                        "Stream {stream} has no sequence {sequence}: its last sequence is {last}."
                    ),
                    [
                        ("stream", stream.as_str().into()),
                        ("sequence", f64::from(*sequence).into()),
                        ("lastSequence", f64::from(last).into()),
                    ],
                ));
            }
            store_entry(txn, owner, stream, *sequence, value, created_at)
        }
        Record::Head { stream, last } => {
            let head = StreamHead {
                last_sequence: *last,
            };
            txn.put(&layout::head(owner, stream), &head.encode_to_vec())
        }
        Record::Truncation { stream, after, at } => {
            let mark = TruncationMark {
                after_sequence: *after,
                at_sequence: *at,
            };
            let key = layout::mark(owner, stream, txn.position());
            txn.put(&key, &mark.encode_to_vec())
        }
        Record::Blob { hash, value } => blobs::write(txn, owner, hash, value),
    }
}
