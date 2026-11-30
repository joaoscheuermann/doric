//! `storage/v2`'s `Import` and `Inspect` (spec "The storage contract",
//! "Import, Inspect and Check"): the platform's writes and decoded reads, which
//! name their prefix in the request. Only the caller `doric` reaches them
//! ([`platform_only`]). `Check` comes with S88.

pub mod import;
pub mod inspect;

use doric_bundle::{Caller, ContractError};

/// The message of [`platform_only`]'s refusal (Q34).
pub const PLATFORM_ONLY: &str = "Only the platform calls storage/v2's Import, Inspect and Check.";

/// Admits only the caller `doric` ([`doric_sqlite::DORIC`]), before any
/// other check or any I/O.
///
/// # Errors
///
/// `not_owner`, message [`PLATFORM_ONLY`], no details, for any other
/// `caller.bundle_id`, whatever its generation.
pub fn platform_only(caller: &Caller) -> Result<(), ContractError> {
    if caller.bundle_id == doric_sqlite::DORIC {
        Ok(())
    } else {
        Err(ContractError::new("not_owner", PLATFORM_ONLY))
    }
}

/// `error` with `fields` merged into its details: each field is added
/// unless the details already hold that name, which keeps its value. Code
/// and message stay as they are. An error with no details gains exactly
/// `fields`. Pure.
pub(crate) fn with_details(
    mut error: ContractError,
    fields: &[(&str, prost_types::Value)],
) -> ContractError {
    let details = error
        .details
        .get_or_insert_with(prost_types::Struct::default);
    for (name, value) in fields {
        details
            .fields
            .entry((*name).to_owned())
            .or_insert_with(|| value.clone());
    }
    error
}

#[cfg(test)]
mod tests;
