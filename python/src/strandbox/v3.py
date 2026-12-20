"""Format v3 helpers: per-list email digests and the archive envelope (FORMAT.md § 1, § 8.7).

Mirrors packages/crypto/src/v3.ts.
"""

from typing import Any

from .encoding import b32, b64, from_b64, utf8
from .jcs import canonical_bytes
from .primitives import XNONCE_LEN, aead_open, aead_seal, hkdf_sha256, random_bytes, sha256

_WS = " \t\n\r\x0b\x0c"


def normalize_email(email: str) -> str:
    """Strips ASCII whitespace at both ends and lower-cases ASCII letters, nothing else (identical in TypeScript)."""
    s = email.strip(_WS)
    return "".join(chr(ord(c) + 32) if "A" <= c <= "Z" else c for c in s)


def email_digest(list_id: str, email: str) -> str:
    """b64(HKDF-SHA256(ikm = normalize(email), salt = list_id, info = "strandbox/v3/email-digest"))."""
    return b64(hkdf_sha256(utf8(normalize_email(email)), "strandbox/v3/email-digest", 32, utf8(list_id)))


def archive_id(file: bytes) -> str:
    """archive-id = "a_" + b32(SHA-256(bytes of the archive file)[0:16])."""
    return "a_" + b32(sha256(file)[:16])


def _archive_aad(list_id: str, epoch: str, kid: str) -> bytes:
    return utf8("strandbox/v3/archive\n") + canonical_bytes({"epoch": epoch, "kid": kid, "list_id": list_id})


def seal_archive(
    key: bytes, *, list_id: str, epoch: str, kid: str, plain: bytes, nonce: bytes | None = None
) -> dict[str, Any]:
    n = nonce if nonce is not None else random_bytes(XNONCE_LEN)
    ct = aead_seal(key, n, plain, _archive_aad(list_id, epoch, kid))
    return {"v": 3, "list_id": list_id, "epoch": epoch, "kid": kid, "nonce": b64(n), "ct": b64(ct)}


def open_archive(key: bytes, env: dict[str, Any]) -> bytes:
    """Raises if authentication fails."""
    return aead_open(
        key, from_b64(env["nonce"]), from_b64(env["ct"]), _archive_aad(env["list_id"], env["epoch"], env["kid"])
    )
