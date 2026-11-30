//! S88a: each broken invariant of the layout, made by a KV write over the
//! store of [`full_store`], is its `problem` at its key (C2–C8).

use super::{super::*, found, violation};
use crate::{
    keys::{self, Element},
    layout::{BlobHeader, StreamHead, TypeDeclaration},
    testing::{PAIR, PLAIN},
};

type Found = Vec<(String, String, Vec<u8>)>;

/// The violations of `problem` among `found`.
fn only(found: &Found, problem: &str) -> Found {
    found
        .iter()
        .filter(|(name, _, _)| name == problem)
        .cloned()
        .collect()
}

fn text(value: &str) -> Element {
    Element::String(value.to_owned())
}

/// The key, under `a`, of the index entry of `name` over `values`, with the
/// document's id last when the index is not unique.
fn index_key(name: &str, values: &[&str], id: Option<&str>) -> Vec<u8> {
    let values: Vec<Element> = values.iter().map(|value| text(value)).collect();
    layout::prefixed(
        "a",
        &layout::index(NOTE, name, &values, id).expect("an index key"),
    )
}

/// A `fixture.v1.Plain` document `p` of `a`, imported into `engine`; its
/// header's key.
async fn plain_document(engine: &SqliteEngine) -> Vec<u8> {
    let mut requests = vec![start("a", Vec::new())];
    requests.extend(valued(
        document(PLAIN, "p", 1.0, UPDATED_FIRST),
        &note("text", "x"),
    ));
    import(engine, requests).await.expect("the plain imports");
    layout::document("a", PLAIN, "p")
}

#[tokio::test]
async fn a_missing_or_short_chunk_is_chunk_missing_at_its_record() {
    let blob_hash = sha256(&blob_bytes());
    let entry_value = bytes(1_500_000);
    let mut big_entry = vec![start("a", Vec::new()), head(STREAM, 4.0)];
    big_entry.extend(valued(entry(STREAM, 4.0, &created(4)), &entry_value));
    let second_chunk = layout::chunk("a", NOTE, "n2", 2);
    let first_chunk = layout::chunk("a", NOTE, "n2", 1);
    let cases = [
        (second_chunk.clone(), None),
        (layout::entry_chunk("a", STREAM, 4, 1), None),
        (layout::blob_chunk("a", &blob_hash, 1), None),
        (first_chunk.clone(), Some(983_040 / 2)),
    ];
    let records = [
        layout::document("a", NOTE, "n2"),
        layout::entry("a", STREAM, 4),
        layout::blob("a", &blob_hash),
        layout::document("a", NOTE, "n2"),
    ];

    for ((chunk, shortened), record) in cases.into_iter().zip(records) {
        let (_dir, engine) = full_store().await;
        import(&engine, big_entry.clone())
            .await
            .expect("the big entry imports");
        let stored = value_of(&engine, chunk.clone())
            .await
            .expect("the chunk is stored");
        match shortened {
            Some(len) => put_raw(&engine, chunk.clone(), stored[..len].to_vec()).await,
            None => delete_raw(&engine, chunk.clone()).await,
        }

        assert_eq!(
            found(&engine).await,
            vec![violation("chunk_missing", "a", record)],
            "{}",
            doric_sqlite::hex(&chunk)
        );
    }
}

#[tokio::test]
async fn a_unique_entry_deleted_or_naming_another_document_is_index_missing() {
    let unique = index_key("byTitle", &["First"], None);
    let first = layout::document("a", NOTE, "n1");

    let (_dir, deleted) = full_store().await;
    delete_raw(&deleted, unique.clone()).await;
    let (_dir, rewritten) = full_store().await;
    assert_eq!(
        value_of(&rewritten, unique.clone()).await,
        Some(b"n1".to_vec()),
        "a unique entry holds its document's id"
    );
    put_raw(&rewritten, unique.clone(), b"n2".to_vec()).await;

    assert_eq!(
        found(&deleted).await,
        vec![violation("index_missing", "a", first.clone())]
    );
    assert_eq!(
        found(&rewritten).await,
        vec![
            violation("index_missing", "a", first),
            violation("index_orphan", "a", unique),
        ]
    );
}

#[tokio::test]
async fn an_entry_of_no_document_or_of_no_declared_index_is_index_orphan() {
    let listed = index_key("byTag", &["red"], Some("n1"));
    let absent_id = index_key("byTag", &["red"], Some("ghost"));
    let undeclared = index_key("byNothing", &["x"], Some("n1"));

    for orphan in [absent_id, undeclared] {
        let (_dir, engine) = full_store().await;
        let value = value_of(&engine, listed.clone())
            .await
            .expect("n1's byTag entry");
        put_raw(&engine, orphan.clone(), value).await;

        assert_eq!(
            found(&engine).await,
            vec![violation("index_orphan", "a", orphan)]
        );
    }
}

#[tokio::test]
async fn a_value_or_header_that_does_not_decode_or_has_no_type_is_value_undecodable() {
    let first = layout::document("a", NOTE, "n1");
    let (_dir, bad_value) = full_store().await;
    let mut header = DocumentHeader::decode(
        value_of(&bad_value, first.clone())
            .await
            .expect("n1's header")
            .as_slice(),
    )
    .expect("a header");
    // Field 1 claims 5 bytes and holds 1.
    header.chunk = vec![0x0A, 0x05, b'x'];
    header.value_size = 3;
    put_raw(&bad_value, first.clone(), header.encode_to_vec()).await;

    let (_dir, bad_header) = full_store().await;
    let plain = plain_document(&bad_header).await;
    put_raw(&bad_header, plain.clone(), vec![0xFF, 0xFF, 0xFF, 0xFF]).await;

    let (_dir, no_type) = full_store().await;
    let plain_header = value_of(&no_type, plain_document(&no_type).await)
        .await
        .expect("p's header");
    let ghost = layout::document("a", "a.ghost/v1", "g");
    put_raw(&no_type, ghost.clone(), plain_header).await;

    assert_eq!(
        found(&bad_value).await,
        vec![violation("value_undecodable", "a", first)]
    );
    assert_eq!(
        found(&bad_header).await,
        vec![violation("value_undecodable", "a", plain)]
    );
    assert_eq!(
        found(&no_type).await,
        vec![violation("value_undecodable", "a", ghost)]
    );
}

#[tokio::test]
async fn a_head_below_its_entries_or_missing_is_stream_behind_once() {
    let head_key = layout::head("a", STREAM);
    let entries = layout::under("a", &["stream.entry", STREAM]);
    let (_dir, behind) = full_store().await;
    put_raw(
        &behind,
        head_key.clone(),
        StreamHead { last_sequence: 2 }.encode_to_vec(),
    )
    .await;
    let (_dir, headless) = full_store().await;
    delete_raw(&headless, head_key.clone()).await;

    for (engine, head_may_be_named) in [(&behind, true), (&headless, false)] {
        let found = found(engine).await;

        assert_eq!(found.len(), 1, "{found:?}");
        let (problem, prefix, key) = &found[0];
        assert_eq!((problem.as_str(), prefix.as_str()), ("stream_behind", "a"));
        let an_entry = *key >= entries.start && *key < entries.end;
        assert!(
            an_entry || (head_may_be_named && *key == head_key),
            "{}",
            doric_sqlite::hex(key)
        );
    }
}

#[tokio::test]
async fn a_blob_whose_bytes_changed_is_blob_mismatch() {
    let (_dir, engine) = full_store().await;
    let hash = sha256(&blob_bytes());
    let header = BlobHeader::decode(
        value_of(&engine, layout::blob("a", &hash))
            .await
            .expect("the blob's header")
            .as_slice(),
    )
    .expect("a header");
    assert_eq!(header.chunk_count, 1);
    let chunk = layout::blob_chunk("a", &hash, 1);
    let mut stored = value_of(&engine, chunk.clone())
        .await
        .expect("the blob's chunk");
    stored[0] ^= 0xFF;
    put_raw(&engine, chunk, stored).await;

    assert_eq!(
        found(&engine).await,
        vec![violation("blob_mismatch", "a", layout::blob("a", &hash))]
    );
}

#[tokio::test]
async fn a_schema_deleted_or_not_a_set_is_schema_missing_at_each_declaration() {
    let mut declarations = vec![
        layout::declaration("a", NOTE),
        layout::declaration("a", PAIR),
        layout::declaration("a", PLAIN),
    ];
    declarations.sort();
    let expected: Found = declarations
        .into_iter()
        .map(|key| violation("schema_missing", "a", key))
        .collect();

    for replacement in [None, Some(b"not a set".to_vec())] {
        let (_dir, engine) = full_store().await;
        let declaration = TypeDeclaration::decode(
            value_of(&engine, layout::declaration("a", NOTE))
                .await
                .expect("a declaration")
                .as_slice(),
        )
        .expect("a declaration");
        let schema = layout::schema("a", &declaration.schema);
        assert!(value_of(&engine, schema.clone()).await.is_some());
        match replacement {
            Some(bytes) => put_raw(&engine, schema, bytes).await,
            None => delete_raw(&engine, schema).await,
        }

        assert_eq!(only(&found(&engine).await, "schema_missing"), expected);
    }
}

#[tokio::test]
async fn a_key_that_names_no_record_or_sits_under_another_prefix() {
    let (_dir, engine) = full_store().await;
    let nope = keys::key("a", &[text("nope")]).expect("a key");
    put_raw(&engine, b"x".to_vec(), b"v".to_vec()).await;
    put_raw(&engine, b"runtime/\xFE".to_vec(), b"v".to_vec()).await;
    put_raw(&engine, nope.clone(), b"v".to_vec()).await;
    let (_dir, moved) = full_store().await;
    let plain_header = value_of(&moved, plain_document(&moved).await)
        .await
        .expect("p's header");
    let elsewhere = layout::document("b", PLAIN, "p");
    put_raw(&moved, elsewhere.clone(), plain_header).await;

    let mut expected = vec![
        violation("key_undecodable", "", b"x".to_vec()),
        violation("key_undecodable", "a", nope),
        violation("key_undecodable", "runtime", b"runtime/\xFE".to_vec()),
    ];
    expected.sort_by(|left, right| left.2.cmp(&right.2));
    assert_eq!(found(&engine).await, expected);
    assert_eq!(
        only(&found(&moved).await, "wrong_prefix"),
        vec![violation("wrong_prefix", "b", elsewhere)]
    );
}
