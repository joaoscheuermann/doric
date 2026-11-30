//! S88a: the refusals of `Inspect`'s `tuples` and `raw` before any I/O, and
//! the ranges that answer nothing without an error (X8).

use prost_types::{ListValue, Struct};

use super::{
    super::{
        inspect::{inspected, refused, string},
        *,
    },
    number, of_raw, of_tuples,
};
use crate::{admin::inspect::check, v2::InspectRequest};

#[test]
fn a_tuples_bundle_is_a_bundle_id_or_doric() {
    for bundle in ["Bad", "a/b", ""] {
        let error = refused(&of_tuples(bundle, Vec::new(), Vec::new(), 10));

        assert_eq!(error.code, "invalid_input", "{bundle:?}");
        assert_eq!(detail_str(&error, "bundle").as_deref(), Some(bundle));
    }
    assert!(check(&of_tuples("doric", Vec::new(), Vec::new(), 10)).is_ok());
    assert!(check(&of_tuples("a-b2", Vec::new(), Vec::new(), 10)).is_ok());
}

#[test]
fn a_tuples_element_is_null_a_boolean_a_finite_number_or_a_string() {
    let bad = [
        Value {
            kind: Some(Kind::StructValue(Struct::default())),
        },
        Value {
            kind: Some(Kind::ListValue(ListValue::default())),
        },
        Value { kind: None },
        number(f64::NAN),
        number(f64::INFINITY),
    ];
    for element in bad {
        let error = refused(&of_tuples(
            "a",
            vec![string("doc"), element.clone()],
            Vec::new(),
            10,
        ));

        assert_eq!(error.code, "invalid_input", "{element:?}");
        assert_eq!(crate::testing::detail_num(&error, "tuple"), Some(1.0));
    }
    let good = vec![
        Value {
            kind: Some(Kind::NullValue(0)),
        },
        Value {
            kind: Some(Kind::BoolValue(true)),
        },
        number(-1.5),
        string("x"),
    ];
    assert!(check(&of_tuples("a", good, Vec::new(), 10)).is_ok());
}

#[test]
fn the_limit_of_tuples_and_raw_is_one_to_one_thousand() {
    let scopes: [fn(u32) -> InspectRequest; 2] = [
        |limit| of_tuples("a", Vec::new(), Vec::new(), limit),
        |limit| of_raw(b"a/", b"a0", limit),
    ];
    for limited in scopes {
        let zero = refused(&limited(0));
        let over = refused(&limited(1001));

        assert_eq!(
            (zero.code.as_str(), zero.message.as_str()),
            ("invalid_input", "An Inspect limit is 1 to 1000; 0 is not.")
        );
        assert_eq!(over.code, "limit_exceeded");
        assert_eq!(detail_str(&over, "limit").as_deref(), Some("rangeLimit"));
        assert!(check(&limited(1)).is_ok());
        assert!(check(&limited(1000)).is_ok());
    }
}

#[tokio::test]
async fn a_raw_range_that_is_empty_answers_nothing() {
    let (_dir, engine) = full_store().await;

    let reversed = inspected(&engine, of_raw(b"a/x", b"a/", 10))
        .await
        .expect("a reversed range is not an error");
    let no_end = inspected(&engine, of_raw(b"a/", b"", 10))
        .await
        .expect("an empty end is not an error");
    let equal = inspected(&engine, of_raw(b"a/", b"a/", 10))
        .await
        .expect("an empty range is not an error");

    assert!(reversed.is_empty());
    assert!(no_end.is_empty());
    assert!(equal.is_empty());
}
