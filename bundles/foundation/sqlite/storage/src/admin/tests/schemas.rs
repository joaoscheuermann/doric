//! S87a: `ImportStart`'s set without the generation rule (I7), a type the
//! set does not declare (I8), and a set of 2 MiB (PF7, I9).

use tokio_stream::StreamExt as _;

use super::*;
use crate::{
    register::{self, Registrations},
    testing::{NOTE_BY_TAG, PLAIN, caller},
};

/// The stored declaration of [`NOTE`] under `a`.
async fn note_declaration(engine: &SqliteEngine) -> layout::TypeDeclaration {
    let bytes = value_of(engine, layout::declaration("a", NOTE))
        .await
        .expect("a declaration of a.note/v1");
    layout::TypeDeclaration::decode(bytes.as_slice()).expect("a declaration")
}

#[tokio::test]
async fn an_import_registers_without_the_generation_rule() {
    let (_dir, engine) = open_temp();
    let registration =
        register::prepare(&caller("a", 5), documents_set(NOTE_INDEXES)).expect("the set is valid");
    Registrations::default()
        .apply(&engine, registration)
        .await
        .expect("generation 5 registers");
    let other = documents_set(NOTE_BY_TAG);

    import(&engine, vec![start("a", other.clone())])
        .await
        .expect("the start imports");

    let declaration = note_declaration(&engine).await;
    let names: Vec<&str> = declaration
        .indexes
        .iter()
        .map(|index| index.name.as_str())
        .collect();
    assert_eq!(names, vec!["byTag"]);
    let hash = sha256(&other);
    let hex = hash.strip_prefix("sha256:").expect("a prefix");
    assert_eq!(declaration.schema, hex);
    assert_eq!(
        value_of(&engine, layout::current("a")).await,
        Some(hex.as_bytes().to_vec())
    );
    assert_eq!(
        value_of(&engine, layout::schema("a", hex)).await,
        Some(other)
    );
}

#[tokio::test]
async fn an_empty_descriptor_set_changes_no_stored_schema() {
    let (_dir, engine) = documents_store().await;
    let schema_keys = |keys: Vec<Vec<u8>>| -> Vec<Vec<u8>> {
        let under = |tuple: &[&str]| layout::under("a", tuple);
        let ranges = [under(&["schema"]), under(&["type"])];
        keys.into_iter()
            .filter(|key| {
                ranges
                    .iter()
                    .any(|range| range.start <= *key && *key < range.end)
                    || *key == layout::current("a")
            })
            .collect()
    };
    let before = schema_keys(all_keys(&engine).await);
    let declaration = note_declaration(&engine).await;
    let current = value_of(&engine, layout::current("a")).await;
    let mut requests = vec![start("a", Vec::new())];
    requests.extend(valued(document(PLAIN, "p", 1.0, UPDATED_FIRST), b"text"));

    import(&engine, requests).await.expect("the call imports");

    assert_eq!(schema_keys(all_keys(&engine).await), before);
    assert_eq!(note_declaration(&engine).await, declaration);
    assert_eq!(value_of(&engine, layout::current("a")).await, current);
}

#[tokio::test]
async fn a_document_of_an_undeclared_type_is_unknown_and_nothing_is_written() {
    let (_dir, engine) = open_temp();
    let mut requests = vec![start("a", documents_set(NOTE_INDEXES))];
    requests.extend(valued(
        document(NOTE, "n", 1.0, UPDATED_FIRST),
        &note("T", "x"),
    ));
    requests.extend(valued(
        document("a.other/v1", "o", 1.0, UPDATED_FIRST),
        b"other",
    ));

    let before = all_keys(&engine).await;

    let error = import(&engine, requests)
        .await
        .expect_err("the call is refused");

    assert_eq!(error.code, "unknown_type");
    assert_eq!(detail_str(&error, "type").as_deref(), Some("a.other/v1"));
    assert_eq!(detail_str(&error, "id").as_deref(), Some("o"));
    assert_eq!(all_keys(&engine).await, before);
    assert_eq!(value_of(&engine, layout::current("a")).await, None);
}

/// [`documents_set`]`(`[`NOTE_INDEXES`]`)` padded to exactly `len` bytes
/// with a comment in its file's source info.
pub(super) fn padded_set(len: usize) -> Vec<u8> {
    let mut set = prost_types::FileDescriptorSet::decode(documents_set(NOTE_INDEXES).as_slice())
        .expect("a descriptor set");
    let file = set
        .file
        .iter()
        .position(|file| file.name() == "fixture/v1/test.proto")
        .expect("the fixture's file");
    let mut comment = 0;
    loop {
        set.file[file].source_code_info = Some(prost_types::SourceCodeInfo {
            location: vec![prost_types::source_code_info::Location {
                span: vec![0, 0, 0],
                leading_comments: Some("c".repeat(comment)),
                ..prost_types::source_code_info::Location::default()
            }],
        });
        let size = set.encoded_len();
        if size == len {
            return set.encode_to_vec();
        }
        comment = if size < len {
            comment + (len - size)
        } else {
            comment - (size - len).min(comment).max(1)
        };
    }
}

#[tokio::test]
async fn a_descriptor_set_of_two_mib_is_stored_and_read_whole_by_the_platform() {
    let (_dir, engine) = open_temp();
    let set = padded_set(2_097_152);
    assert_eq!(set.len(), 2_097_152);

    import(&engine, vec![start("a", set.clone())])
        .await
        .expect("the set imports");

    let hash = sha256(&set);
    let key = layout::schema("a", hash.strip_prefix("sha256:").expect("a prefix"));
    let request = doric_sqlite::kv::GetRequest {
        keys: vec![key.clone()],
    };
    doric_sqlite::limits::get(doric_sqlite::DORIC, &request).expect("doric may get the key");
    let answers: Vec<_> = engine.get(request.keys).collect().await;
    assert_eq!(answers.len(), 1);
    let answer = answers
        .into_iter()
        .next()
        .expect("one answer")
        .expect("the get succeeds");
    assert_eq!(answer.key, key);
    assert_eq!(answer.value.map(|value| value.len()), Some(2_097_152));
    assert_eq!(value_of(&engine, key).await, Some(set));
}
