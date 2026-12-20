import pytest

from strandbox.encoding import b32, utf8
from strandbox.ids import member_id_from_pub, ulid
from strandbox.jcs import canonicalize
from strandbox.keys import (
    PRF_SALT,
    add_prf_wrap,
    bundle_of,
    device_from_seed,
    fingerprint,
    generate_device,
    generate_identity,
    generate_list_key,
    generate_recovery_key,
    identity_from_bundle,
    kek_from_prf,
    kek_from_recovery,
    open_identity_with_prf,
    open_identity_with_recovery,
    recovery_key_from_phrase,
    recovery_key_to_phrase,
    remove_wrap,
    seal_identity,
    unseal_identity_with_prf,
    unseal_identity_with_recovery,
    unwrap_list_key,
    wrap_list_key,
)
from strandbox.primitives import aead_open, aead_seal, hkdf_sha256, sha256, sign_object, verify_object


def fake_prf(n: int) -> bytes:
    return bytes([n]) * 32


def test_jcs():
    assert canonicalize({"b": 1, "a": "é", "c": [True, None]}) == '{"a":"é","b":1,"c":[true,null]}'
    with pytest.raises(ValueError):
        canonicalize({"x": 1.5})


def test_hkdf_rfc5869_case1():
    ikm = bytes.fromhex("0b" * 22)
    salt = bytes.fromhex("000102030405060708090a0b0c")
    info = bytes.fromhex("f0f1f2f3f4f5f6f7f8f9").decode("latin-1")
    # info must be raw bytes: we go through latin-1 only for this non-ASCII vector
    from strandbox import primitives

    orig = primitives.utf8
    primitives.utf8 = lambda s: s.encode("latin-1")
    try:
        okm = hkdf_sha256(ikm, info, 42, salt)
    finally:
        primitives.utf8 = orig
    assert okm.hex() == ("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865")


def test_signatures_domain_separation():
    d = generate_device()
    o = sign_object("log", {"v": 1, "seq": 1}, d.seed)
    assert verify_object("log", o, d.pub)
    assert not verify_object("member", o, d.pub)
    assert not verify_object("log", {**o, "seq": 2}, d.pub)


def test_aead():
    k = generate_list_key()
    n = bytes(24)
    ct = aead_seal(k, n, b"secret", b"aad")
    assert aead_open(k, n, ct, b"aad") == b"secret"
    with pytest.raises(Exception):  # noqa: B017
        aead_open(k, n, ct, b"autre")


def test_ids():
    d = device_from_seed(bytes([3]) * 32)
    assert d.device_id.startswith("d_") and len(d.device_id) == 18
    assert len(member_id_from_pub(d.pub)) == 24
    assert ulid(1000) < ulid(2000) and len(ulid()) == 26
    assert b32(b"\xff") == "74"
    assert "seed" not in repr(d)


def test_recovery_and_kek():
    k = generate_recovery_key()
    p = recovery_key_to_phrase(k)
    assert len(p.split()) == 24
    assert recovery_key_from_phrase("  " + p.upper() + " ") == k
    w = p.split()
    w[0] = "ability" if w[0] == "abandon" else "abandon"
    with pytest.raises(ValueError):
        recovery_key_from_phrase(" ".join(w))
    assert kek_from_prf(fake_prf(1)) == kek_from_prf(fake_prf(1))
    assert kek_from_prf(fake_prf(1)) != kek_from_prf(fake_prf(2))
    assert kek_from_prf(fake_prf(1)) != kek_from_recovery(fake_prf(1))
    with pytest.raises(ValueError):
        kek_from_prf(bytes(16))
    assert sha256(utf8("strandbox/v1/identity")) == PRF_SALT


def test_identity_file():
    ident = generate_identity()
    rk = generate_recovery_key()
    f = seal_identity(bundle_of(ident), [("cred-A", fake_prf(7))], rk)
    assert ident.age_identity not in str(f)
    assert identity_from_bundle(open_identity_with_prf(f, "cred-A", fake_prf(7))).member_id == ident.member_id
    assert open_identity_with_recovery(f, rk)["age_identity"] == ident.age_identity
    with pytest.raises(Exception):  # noqa: B017
        open_identity_with_prf(f, "cred-A", fake_prf(8))
    with pytest.raises(Exception):  # noqa: B017
        open_identity_with_recovery(f, generate_recovery_key())
    assert "AGE-SECRET" not in repr(ident)


def _ids(f):
    return [w.get("credential_id") or w["kind"] for w in f["wraps"]]


def test_identity_file_add_replace_remove_passkey_wrap():
    ident = generate_identity()
    rk = generate_recovery_key()
    f = seal_identity(bundle_of(ident), [("cred-A", fake_prf(7))], rk)
    bundle, dek = unseal_identity_with_recovery(f, rk)
    assert bundle["age_identity"] == ident.age_identity
    assert unseal_identity_with_prf(f, "cred-A", fake_prf(7))[1] == dek

    added = add_prf_wrap(f, dek, "cred-B", fake_prf(9))
    assert (added["nonce"], added["ct"]) == (f["nonce"], f["ct"])
    assert _ids(added) == ["cred-A", "cred-B", "recovery"]
    assert added["wraps"][0] == f["wraps"][0] and added["wraps"][2] == f["wraps"][1]
    assert len(f["wraps"]) == 2
    for cred, prf in (("cred-A", fake_prf(7)), ("cred-B", fake_prf(9))):
        assert open_identity_with_prf(added, cred, prf)["age_identity"] == ident.age_identity
    assert open_identity_with_recovery(added, rk)["age_identity"] == ident.age_identity

    replaced = add_prf_wrap(added, dek, "cred-A", fake_prf(10))
    assert _ids(replaced) == ["cred-A", "cred-B", "recovery"]
    assert open_identity_with_prf(replaced, "cred-A", fake_prf(10))["age_identity"] == ident.age_identity
    with pytest.raises(Exception):  # noqa: B017
        open_identity_with_prf(replaced, "cred-A", fake_prf(7))
    assert open_identity_with_prf(replaced, "cred-B", fake_prf(9))["age_identity"] == ident.age_identity

    removed = remove_wrap(replaced, "cred-A")
    assert _ids(removed) == ["cred-B", "recovery"]
    with pytest.raises(ValueError, match="no wrap for this passkey"):
        open_identity_with_prf(removed, "cred-A", fake_prf(10))
    with pytest.raises(ValueError, match="no wrap for this passkey"):
        remove_wrap(removed, "cred-A")
    assert open_identity_with_recovery(remove_wrap(removed, "cred-B"), rk)["age_identity"] == ident.age_identity

    other = seal_identity(bundle_of(generate_identity()), [], generate_recovery_key())
    with pytest.raises(ValueError, match="this key does not open this identity file"):
        add_prf_wrap(other, dek, "cred-C", fake_prf(1))
    with pytest.raises(ValueError, match="a passkey wrap needs a credential id"):
        add_prf_wrap(f, dek, "", fake_prf(1))


def test_list_key_wrap():
    alice, bob = generate_identity(), generate_identity()
    key = generate_list_key()
    data = wrap_list_key(alice, bob.member_id, bob.age_recipient, "L1", 2, key)

    def pubs(mid):
        return alice.ed_pub if mid == alice.member_id else None

    assert unwrap_list_key(bob, data, "L1", 2, pubs) == key
    for args in (("L1", 3, pubs), ("L2", 2, pubs), ("L1", 2, lambda _m: None)):
        with pytest.raises(Exception):  # noqa: B017
            unwrap_list_key(bob, data, *args)
    with pytest.raises(Exception):  # noqa: B017
        unwrap_list_key(alice, data, "L1", 2, pubs)


def test_fingerprint():
    ident = generate_identity()
    f = fingerprint(ident.ed_pub, ident.age_recipient)
    assert len(f) == 6 and f == fingerprint(ident.ed_pub, ident.age_recipient)
