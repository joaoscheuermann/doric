//! S87a: `Import` written to a store (I1) and the shared support of
//! `admin`'s tests; in [`indexes`], index keys and unique values (I2); in
//! [`records`], heads, entries, marks and the caller
//! (I4–I6); in [`schemas`], `ImportStart`'s set and unknown types (I7–I9);
//! in [`refusals`], the refusals before any I/O (I3); in [`inspect`],
//! `Inspect` (N1–N4). S88a: in [`scopes`], `Inspect`'s `tuples` and `raw`
//! (X1–X9); in [`check`], `Check` (C1–C10).

mod check;
mod indexes;
mod inspect;
mod records;
mod refusals;
mod schemas;
mod scopes;

use std::ops::ControlFlow;

use doric_bundle::ContractError;
use doric_sqlite::{KeyRange, KvEngine as _, SqliteEngine};
use prost::Message as _;
use prost_types::{Value, value::Kind};
use sha2::{Digest as _, Sha256};

use super::import::{Import, Imported, apply};
use crate::{
    blobs,
    commit::PART_BYTES,
    documents,
    layout::{self, DocumentHeader},
    schema::Pools,
    streams,
    testing::{
        NOTE, NOTE_INDEXES, TempDir, detail_str, documents_set, documents_store, note, open_temp,
    },
    v2::{
        GetRequest, ImportBlob, ImportDocument, ImportEntry, ImportRequest, ImportResponse,
        ImportStart, ImportStreamHead, ImportTruncation, ReadRequest, StreamRead,
        get_blob_response, get_response, import_request::Item, read_response,
    },
};

/// The stream of the fixtures, `a`'s.
pub(super) const STREAM: &str = "a.log/x";
/// The `updatedAt` of the first document of [`full_call`].
pub(super) const UPDATED_FIRST: &str = "2024-03-01T10:00:00.000Z";
/// The `updatedAt` of the second document of [`full_call`].
pub(super) const UPDATED_SECOND: &str = "2024-03-02T11:30:00.250Z";
/// The size of the second document of [`full_call`]: 2.5 MiB.
pub(super) const BIG: usize = 2_621_440;

fn request(item: Item) -> ImportRequest {
    ImportRequest { item: Some(item) }
}

pub(super) fn start(owner: &str, descriptor_set: Vec<u8>) -> ImportRequest {
    request(Item::Start(ImportStart {
        owner: owner.to_owned(),
        descriptor_set,
    }))
}

pub(super) fn document(type_id: &str, id: &str, revision: f64, updated_at: &str) -> ImportRequest {
    request(Item::Document(ImportDocument {
        r#type: type_id.to_owned(),
        id: id.to_owned(),
        revision,
        updated_at: updated_at.to_owned(),
    }))
}

pub(super) fn entry(stream: &str, sequence: f64, created_at: &str) -> ImportRequest {
    request(Item::Entry(ImportEntry {
        stream: stream.to_owned(),
        sequence,
        created_at: created_at.to_owned(),
    }))
}

pub(super) fn head(stream: &str, last_sequence: f64) -> ImportRequest {
    request(Item::StreamHead(ImportStreamHead {
        stream: stream.to_owned(),
        last_sequence,
    }))
}

pub(super) fn truncation(stream: &str, after: f64, at: f64) -> ImportRequest {
    request(Item::Truncation(ImportTruncation {
        stream: stream.to_owned(),
        after_sequence: after,
        at_sequence: at,
    }))
}

pub(super) fn blob(hash: &str) -> ImportRequest {
    request(Item::Blob(ImportBlob {
        hash: hash.to_owned(),
    }))
}

pub(super) fn chunk(bytes: &[u8]) -> ImportRequest {
    request(Item::Chunk(bytes.to_vec()))
}

/// `item`, then `value` in chunks of at most [`PART_BYTES`].
pub(super) fn valued(item: ImportRequest, value: &[u8]) -> Vec<ImportRequest> {
    let mut requests = vec![item];
    requests.extend(value.chunks(PART_BYTES).map(chunk));
    requests
}

/// `sha256:` and the lowercase hex of the SHA-256 of `bytes`.
pub(super) fn sha256(bytes: &[u8]) -> String {
    format!("sha256:{}", doric_sqlite::hex(&Sha256::digest(bytes)))
}

/// `len` bytes in a pattern that is not periodic per chunk.
pub(super) fn bytes(len: usize) -> Vec<u8> {
    (0..len).map(|index| (index * 31 % 251) as u8).collect()
}

/// A `fixture.v1.Note` with `title` and `tag`, padded to exactly `len` bytes
/// with the unknown string field 3, which no index reads.
pub(super) fn big_note(title: &str, tag: &str, len: usize) -> Vec<u8> {
    let mut value = note(title, tag);
    // The tag byte, then a four-byte varint length: a pad of 2^21 to 2^28.
    let pad = len - value.len() - 5;
    value.push((3 << 3) | 2);
    let mut length = pad;
    for _ in 0..3 {
        value.push(u8::try_from(length & 0x7F).expect("seven bits") | 0x80);
        length >>= 7;
    }
    value.push(u8::try_from(length).expect("seven bits"));
    value.extend(std::iter::repeat_n(b'p', pad));
    assert_eq!(value.len(), len);
    value
}

/// `requests` pushed, in order, into one `Import`, then finished.
pub(super) fn checked(requests: Vec<ImportRequest>) -> Result<Imported, ContractError> {
    let mut import = Import::new();
    for request in requests {
        import.push(request)?;
    }
    import.finish()
}

/// `requests` checked, then applied to `engine`.
pub(super) async fn import(
    engine: &SqliteEngine,
    requests: Vec<ImportRequest>,
) -> Result<ImportResponse, ContractError> {
    let imported = checked(requests)?;
    apply(engine, &Pools::default(), imported).await
}

/// Every key of the store, in key order.
pub(super) async fn all_keys(engine: &SqliteEngine) -> Vec<Vec<u8>> {
    let range = KeyRange {
        start: Vec::new(),
        end: vec![0xFF],
        ..KeyRange::default()
    };
    engine
        .read(move |txn| {
            let mut found = Vec::new();
            txn.range(&range, &mut |entry| {
                found.push(entry.key.to_vec());
                ControlFlow::Continue(())
            })?;
            Ok(found)
        })
        .await
        .expect("the read succeeds")
}

/// Writes `value` under the whole `key`, as a KV `Commit` of the platform
/// does, whatever the layout says.
pub(super) async fn put_raw(engine: &SqliteEngine, key: Vec<u8>, value: Vec<u8>) {
    engine
        .commit(vec![doric_sqlite::limits::Item::Put { key, value }])
        .await
        .expect("the put commits");
}

/// Removes the whole `key`, as a KV `Commit` of the platform does.
pub(super) async fn delete_raw(engine: &SqliteEngine, key: Vec<u8>) {
    engine
        .commit(vec![doric_sqlite::limits::Item::Delete(key)])
        .await
        .expect("the delete commits");
}

/// The value of the store's `key`, or `None`.
pub(super) async fn value_of(engine: &SqliteEngine, key: Vec<u8>) -> Option<Vec<u8>> {
    engine
        .read(move |txn| txn.get(&key))
        .await
        .expect("the read succeeds")
        .map(|(value, _)| value)
}

/// The stored header of `(type_id, id)` under `a`.
async fn stored(engine: &SqliteEngine, type_id: &str, id: &str) -> Option<DocumentHeader> {
    let bytes = value_of(engine, layout::document("a", type_id, id)).await?;
    Some(DocumentHeader::decode(bytes.as_slice()).expect("a header"))
}

/// The revision and value `documents::get` answers to `a` for `(type_id, id)`.
pub(super) async fn get(engine: &SqliteEngine, type_id: &str, id: &str) -> Option<(f64, Vec<u8>)> {
    let request = GetRequest {
        r#type: type_id.to_owned(),
        id: id.to_owned(),
    };
    let items = engine
        .read(move |txn| {
            let mut items = Vec::new();
            documents::get(txn, "a", &request, &mut |response| {
                items.push(response.item.expect("an item"));
                ControlFlow::Continue(())
            })?;
            Ok(items)
        })
        .await
        .expect("the get succeeds");
    let mut items = items.into_iter();
    let revision = match items.next()? {
        get_response::Item::Document(document) => document.revision,
        get_response::Item::Chunk(_) => panic!("a chunk before the document"),
    };
    let value = items
        .flat_map(|item| match item {
            get_response::Item::Chunk(bytes) => bytes,
            get_response::Item::Document(_) => panic!("a second document"),
        })
        .collect();
    Some((revision, value))
}

/// A `Read` page of `a`'s `stream`: its last sequence, its marks, and its
/// entries' sequence, `createdAt` and value.
type Page = (f64, Vec<(f64, f64)>, Vec<(f64, String, Vec<u8>)>);

/// `streams::check` then `streams::read` of `a`'s `stream` after `after`.
pub(super) async fn read(engine: &SqliteEngine, stream: &str, after: f64) -> Page {
    let request = ReadRequest {
        stream_read: Some(StreamRead {
            stream: stream.to_owned(),
            after_sequence: after,
            limit: 100,
        }),
    };
    let checked = streams::check("a", &request).expect("the read is valid");
    let items = engine
        .read(move |txn| {
            let mut items = Vec::new();
            streams::read(txn, "a", &checked, &mut |response| {
                items.push(response.item.expect("an item"));
                ControlFlow::Continue(())
            })?;
            Ok(items)
        })
        .await
        .expect("the read succeeds");
    let mut items = items.into_iter();
    let Some(read_response::Item::Page(page)) = items.next() else {
        panic!("the first item is not the page");
    };
    let marks = page
        .truncations
        .iter()
        .map(|mark| (mark.after_sequence, mark.at_sequence))
        .collect();
    let mut entries: Vec<(f64, String, Vec<u8>)> = Vec::new();
    for item in items {
        match item {
            read_response::Item::Entry(entry) => {
                entries.push((entry.sequence, entry.created_at, Vec::new()));
            }
            read_response::Item::Chunk(bytes) => entries
                .last_mut()
                .expect("a chunk after an entry")
                .2
                .extend_from_slice(&bytes),
            read_response::Item::Page(_) => panic!("a second page"),
        }
    }
    (page.last_sequence, marks, entries)
}

/// The bytes `blobs::get` answers to `a` for `hash`, or `None` when it is
/// not found.
async fn get_blob(engine: &SqliteEngine, hash: &str) -> Option<Vec<u8>> {
    let hash = hash.to_owned();
    let items = engine
        .read(move |txn| {
            let mut items = Vec::new();
            blobs::get(txn, "a", &hash, &mut |response| {
                items.push(response.item.expect("an item"));
                ControlFlow::Continue(())
            })?;
            Ok(items)
        })
        .await
        .expect("the blob read succeeds");
    let mut items = items.into_iter();
    let Some(get_blob_response::Item::Head(head)) = items.next() else {
        panic!("the first item is not the head");
    };
    head.found.then(|| {
        items
            .flat_map(|item| match item {
                get_blob_response::Item::Chunk(bytes) => bytes,
                get_blob_response::Item::Head(_) => panic!("a second head"),
            })
            .collect()
    })
}

/// The event of entry `sequence` of the fixtures.
pub(super) fn event(sequence: u32) -> Vec<u8> {
    format!("event-{sequence}").into_bytes()
}

/// The `createdAt` of entry `sequence` of the fixtures.
pub(super) fn created(sequence: u32) -> String {
    format!("2024-02-0{sequence}T08:00:00.000Z")
}

/// The blob of [`full_call`]: 1.5 MiB, two chunks.
pub(super) fn blob_bytes() -> Vec<u8> {
    bytes(1_572_864)
}

/// I1's call as `a`: [`documents_set`]`(`[`NOTE_INDEXES`]`)`, two notes
/// (`n1` at revision 4, `n2` at revision 9 with a value of [`BIG`] bytes),
/// [`STREAM`]'s head 3, its entries 1–3 and the mark `{1, 3}`, and a blob.
pub(super) fn full_call() -> Vec<ImportRequest> {
    let mut requests = vec![start("a", documents_set(NOTE_INDEXES))];
    requests.extend(valued(
        document(NOTE, "n1", 4.0, UPDATED_FIRST),
        &note("First", "red"),
    ));
    requests.extend(valued(
        document(NOTE, "n2", 9.0, UPDATED_SECOND),
        &big_note("Second", "red", BIG),
    ));
    requests.push(head(STREAM, 3.0));
    for sequence in 1..=3 {
        requests.extend(valued(
            entry(STREAM, f64::from(sequence), &created(sequence)),
            &event(sequence),
        ));
    }
    requests.push(truncation(STREAM, 1.0, 3.0));
    let blob_value = blob_bytes();
    requests.extend(valued(blob(&sha256(&blob_value)), &blob_value));
    requests
}

/// A store in a new temporary directory where [`full_call`] was imported.
pub(super) async fn full_store() -> (TempDir, SqliteEngine) {
    let (dir, engine) = open_temp();
    import(&engine, full_call())
        .await
        .expect("the full call imports");
    (dir, engine)
}

#[tokio::test]
async fn a_full_call_writes_every_record_as_sent() {
    let (_dir, engine) = open_temp();

    let response = import(&engine, full_call())
        .await
        .expect("the call imports");

    assert_eq!(
        response,
        ImportResponse {
            documents: 2,
            entries: 3,
            stream_heads: 1,
            truncations: 1,
            blobs: 1,
        }
    );
    assert_eq!(
        get(&engine, NOTE, "n1").await,
        Some((4.0, note("First", "red")))
    );
    assert_eq!(
        get(&engine, NOTE, "n2").await,
        Some((9.0, big_note("Second", "red", BIG)))
    );
    let first = stored(&engine, NOTE, "n1").await.expect("n1's header");
    let second = stored(&engine, NOTE, "n2").await.expect("n2's header");
    assert_eq!(
        (first.updated_at.as_str(), second.updated_at.as_str()),
        (UPDATED_FIRST, UPDATED_SECOND)
    );
    let (last, _, entries) = read(&engine, STREAM, 0.0).await;
    assert_eq!(last, 3.0);
    assert_eq!(
        entries,
        (1..=3)
            .map(|sequence| (f64::from(sequence), created(sequence), event(sequence)))
            .collect::<Vec<_>>()
    );
    let (_, marks, _) = read(&engine, STREAM, 2.0).await;
    assert_eq!(marks, vec![(1.0, 3.0)]);
    let blob_value = blob_bytes();
    assert_eq!(
        get_blob(&engine, &sha256(&blob_value)).await,
        Some(blob_value)
    );
}
