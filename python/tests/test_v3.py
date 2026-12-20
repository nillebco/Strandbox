"""Format v3 primitives: email digests, archives, version 2 member documents. Mirrors packages/crypto/test/v3.test.ts."""

import pytest

from strandbox.encoding import from_b64
from strandbox.keys import generate_device, identity_from_secrets
from strandbox.members import build_member_doc, device_entry, digest_account, validate_member_doc
from strandbox.v3 import archive_id, email_digest, normalize_email, open_archive, seal_archive

PQ_LOOKALIKE = "AGE-SECRET-KEY-1ANSNUKMHFU2DJ09CXEMHWYKQ25FGWKUSJ7J4YNA0Q323M9WWQS0S505ME5"
ACCOUNT = {"provider": "synced", "account_id": "a", "email": "a@example.org"}


def test_normalizes_only_ascii_whitespace_and_ascii_case():
    assert normalize_email("  Alice@Example.COM\t\n") == "alice@example.com"
    assert normalize_email(" Bob@X.org") == " bob@x.org"
    assert normalize_email("ÉLodie@x.org") == "Élodie@x.org"


def test_digest_is_per_list_and_hides_the_address():
    a = email_digest("a" * 26, "alice@example.com")
    assert email_digest("a" * 26, " ALICE@example.com ") == a
    assert email_digest("b" * 26, "alice@example.com") != a
    assert len(from_b64(a)) == 32 and "alice" not in a.lower()


def test_archive_opens_only_with_its_key_and_envelope():
    key = bytes([7]) * 32
    env = seal_archive(key, list_id="l", epoch="e_x", kid="k_y", plain=b"plain")
    assert open_archive(key, env) == b"plain"
    with pytest.raises(Exception):  # noqa: B017
        open_archive(bytes([8]) * 32, env)
    with pytest.raises(Exception):  # noqa: B017
        open_archive(key, {**env, "epoch": "e_z"})
    assert archive_id(b"x").startswith("a_") and len(archive_id(b"x")) == 28


def test_version_2_member_documents_carry_a_digest():
    ident = identity_from_secrets(PQ_LOOKALIKE, bytes(range(32)))
    d = build_member_doc(ident, [digest_account("list", ACCOUNT)], [device_entry(generate_device(), "t")])
    assert validate_member_doc(d, ident.member_id)["v"] == 2
    assert "@example" not in str(d)
    with pytest.raises(ValueError, match="invalid account"):
        validate_member_doc(build_member_doc(ident, [ACCOUNT], []), ident.member_id)
    with pytest.raises(ValueError, match="unknown version"):
        validate_member_doc(build_member_doc(ident, [], [], 3), ident.member_id)
