/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! F-009: the verifier's work is bounded by the header, not by the proof list.
//!
//! A CRX3 header is a repeated `AsymmetricKeyProof` list and the verifier used
//! to run one RSA exponentiation over the complete signed message per proof.
//! These checks pin the three properties that bound the cost: at most four RSA
//! proofs, no repeated public key, and no RSA verification for a proof whose
//! key does not hash to the publisher id the signed header already names.

use astra_extensions::{Crx, CrxError};

const FIXTURE_ID: &str = "cjhefkacmcpjpknoebmbkpljandkpmem";

struct Fixture {
    proof: Vec<u8>,
    public_key: Vec<u8>,
    signature: Vec<u8>,
    signed_data: Vec<u8>,
    zip: Vec<u8>,
}

fn varint(mut value: u64) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            return out;
        }
        out.push(byte | 0x80);
    }
}

fn read_varint(buf: &[u8], at: &mut usize) -> u64 {
    let mut value = 0u64;
    let mut shift = 0;
    loop {
        let byte = buf[*at];
        *at += 1;
        value |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return value;
        }
        shift += 7;
    }
}

/// The length-delimited `(field, body)` pairs of a header, in order.
fn fields(buf: &[u8]) -> Vec<(u64, Vec<u8>)> {
    let mut out = Vec::new();
    let mut at = 0;
    while at < buf.len() {
        let key = read_varint(buf, &mut at);
        let field = key >> 3;
        match key & 7 {
            0 => {
                read_varint(buf, &mut at);
            }
            2 => {
                let len = usize::try_from(read_varint(buf, &mut at)).expect("length fits usize");
                out.push((field, buf[at..at + len].to_vec()));
                at += len;
            }
            other => panic!("unexpected wire type {other}"),
        }
    }
    out
}

fn encoded_field(field: u64, body: &[u8]) -> Vec<u8> {
    let mut out = varint((field << 3) | 2);
    out.extend_from_slice(&varint(body.len() as u64));
    out.extend_from_slice(body);
    out
}

fn proof_body(public_key: &[u8], signature: &[u8]) -> Vec<u8> {
    let mut body = encoded_field(1, public_key);
    body.extend_from_slice(&encoded_field(2, signature));
    body
}

fn crx3(header: &[u8], zip: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"Cr24");
    bytes.extend_from_slice(&3u32.to_le_bytes());
    bytes.extend_from_slice(
        &u32::try_from(header.len())
            .expect("header fits u32")
            .to_le_bytes(),
    );
    bytes.extend_from_slice(header);
    bytes.extend_from_slice(zip);
    bytes
}

fn fixture() -> Fixture {
    let bytes = include_bytes!("fixtures/probe.crx");
    let header_len = u32::from_le_bytes(bytes[8..12].try_into().expect("4 bytes")) as usize;
    let header = &bytes[12..12 + header_len];
    let zip = bytes[12 + header_len..].to_vec();
    let mut proof = None;
    let mut signed_data = None;
    for (field, body) in fields(header) {
        match field {
            2 => proof = Some(body),
            10000 => signed_data = Some(body),
            _ => {}
        }
    }
    let proof = proof.expect("fixture proof");
    let mut public_key = Vec::new();
    let mut signature = Vec::new();
    for (field, body) in fields(&proof) {
        match field {
            1 => public_key = body,
            2 => signature = body,
            _ => {}
        }
    }
    assert!(!public_key.is_empty() && !signature.is_empty());
    Fixture {
        proof: encoded_field(2, &proof),
        public_key,
        signature,
        signed_data: encoded_field(10000, &signed_data.expect("fixture signed data")),
        zip,
    }
}

fn with_proofs(f: &Fixture, proofs: &[Vec<u8>], signed_data: &[u8]) -> Vec<u8> {
    let mut header = Vec::new();
    for proof in proofs {
        header.extend_from_slice(proof);
    }
    header.extend_from_slice(signed_data);
    crx3(&header, &f.zip)
}

#[test]
fn a_header_full_of_copied_proofs_is_refused() {
    // The F-009 shape: one real proof record repeated until the header is as
    // close to its 1 MiB limit as the fixture allows, verified once per record
    // against the whole package on the base.
    let f = fixture();
    let cap = 1usize << 20;
    let copies = (cap - 4096) / f.proof.len();
    assert!(copies > 100, "the fixture must still fill a header");
    let proofs = vec![f.proof.clone(); copies];
    let bytes = with_proofs(&f, &proofs, &f.signed_data);
    let header_len = u32::from_le_bytes(bytes[8..12].try_into().expect("4 bytes")) as usize;
    assert!(
        header_len > cap - f.proof.len() - 4096,
        "the attack header must stay near the {cap}-byte limit"
    );
    assert_eq!(Crx::parse(&bytes).unwrap_err(), CrxError::DuplicateProof);
}

#[test]
fn a_duplicated_proof_is_refused() {
    let f = fixture();
    let bytes = with_proofs(&f, &[f.proof.clone(), f.proof.clone()], &f.signed_data);
    assert_eq!(Crx::parse(&bytes).unwrap_err(), CrxError::DuplicateProof);
}

#[test]
fn more_rsa_proofs_than_the_limit_are_refused() {
    let f = fixture();
    let proofs: Vec<Vec<u8>> = (0u8..5)
        .map(|n| encoded_field(2, &proof_body(&[0x30, 0x82, 0x01, 0x00, n], &[n])))
        .collect();
    let bytes = with_proofs(&f, &proofs, &f.signed_data);
    assert_eq!(Crx::parse(&bytes).unwrap_err(), CrxError::TooManyProofs);
}

#[test]
fn four_proof_records_are_within_the_limit() {
    let f = fixture();
    let mut proofs: Vec<Vec<u8>> = (0u8..3)
        .map(|n| encoded_field(2, &proof_body(&[0x30, 0x82, 0x01, 0x00, n], &[n])))
        .collect();
    proofs.push(f.proof.clone());
    let bytes = with_proofs(&f, &proofs, &f.signed_data);
    let crx = Crx::parse(&bytes).expect("four proofs is within the limit");
    assert_eq!(crx.extension_id(), FIXTURE_ID);
}

#[test]
fn a_header_without_an_rsa_proof_is_refused() {
    let f = fixture();
    let bytes = with_proofs(&f, &[], &f.signed_data);
    assert_eq!(Crx::parse(&bytes).unwrap_err(), CrxError::NoRsaProof);
}

#[test]
fn a_proof_for_another_publisher_is_refused() {
    let f = fixture();
    let mut other_key = f.public_key.clone();
    let last = other_key.len() - 1;
    other_key[last] ^= 0xff;
    let proof = encoded_field(2, &proof_body(&other_key, &f.signature));
    let bytes = with_proofs(&f, &[proof], &f.signed_data);
    assert_eq!(Crx::parse(&bytes).unwrap_err(), CrxError::IdMismatch);
}

#[test]
fn a_secondary_proof_before_the_publisher_proof_still_verifies() {
    // Real Web Store packages carry the migrating key's proof first; only the
    // second proof's key hashes to the signed publisher id.
    let f = fixture();
    let mut other_key = vec![0x30, 0x82, 0x01, 0x00];
    other_key.extend_from_slice(&[0x5a; 0x100]);
    let secondary = encoded_field(2, &proof_body(&other_key, &f.signature));
    let bytes = with_proofs(&f, &[secondary, f.proof.clone()], &f.signed_data);
    let crx = Crx::parse(&bytes).expect("the named publisher proof verifies");
    assert_eq!(crx.extension_id(), FIXTURE_ID);
}

#[test]
fn a_header_without_a_publisher_id_is_refused() {
    let f = fixture();
    let empty_signed_data = encoded_field(10000, &[]);
    let bytes = with_proofs(&f, std::slice::from_ref(&f.proof), &empty_signed_data);
    assert_eq!(Crx::parse(&bytes).unwrap_err(), CrxError::BadSignedData);
}
