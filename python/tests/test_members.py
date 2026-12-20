"""Member document validation."""

import pytest

from strandbox.keys import generate_device, identity_from_secrets
from strandbox.members import build_member_doc, device_entry, validate_member_doc

# Test material only: a throwaway X25519 identity whose recipient happens to start with "age1pq".
PQ_LOOKALIKE = "AGE-SECRET-KEY-1ANSNUKMHFU2DJ09CXEMHWYKQ25FGWKUSJ7J4YNA0Q323M9WWQS0S505ME5"
ACCOUNT = [{"provider": "synced", "account_id": "a", "email": "a@example.org"}]


def _doc(recipient: str | None = None):
    ident = identity_from_secrets(PQ_LOOKALIKE, bytes(range(32)))
    doc = build_member_doc(ident, ACCOUNT, [device_entry(generate_device(), "2026-01-01T00:00:00Z")], 1)
    if recipient is not None:
        doc = {**doc, "age_recipient": recipient}
    return ident, doc


def test_an_x25519_recipient_starting_with_age1pq_is_valid():
    ident, doc = _doc()
    assert ident.age_recipient.startswith("age1pq")
    assert validate_member_doc(doc, ident.member_id)["age_recipient"] == ident.age_recipient


@pytest.mark.parametrize(
    "recipient",
    [
        "age1pq1" + "q" * 60,  # post-quantum recipients have the prefix "age1pq1"
        "age1" + "q" * 57,  # too short
        "age1" + "b" * 58,  # not in the bech32 alphabet
        "AGE1" + "Q" * 58,
        "ssh-ed25519 AAAA",
    ],
)
def test_other_recipient_kinds_are_refused(recipient):
    ident, doc = _doc(recipient)
    with pytest.raises(ValueError, match="invalid age_recipient"):
        validate_member_doc(doc, ident.member_id)
