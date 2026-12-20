"""Primitives: PyNaCl (libsodium) only, plus HKDF (RFC 5869) composed on the stdlib hmac/hashlib."""

import hashlib
import hmac
from typing import Any, Literal

import nacl.bindings as sodium
import nacl.utils
from nacl.exceptions import BadSignatureError
from nacl.signing import SigningKey, VerifyKey

from .encoding import b64, from_b64, utf8
from .jcs import canonical_bytes

XNONCE_LEN = 24
KEY_LEN = 32

SigKind = Literal["log", "membership", "member", "list", "listkey"]


def random_bytes(n: int) -> bytes:
    return nacl.utils.random(n)


def sha256(b: bytes) -> bytes:
    return hashlib.sha256(b).digest()


def sha256_hex(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def aead_seal(key: bytes, nonce: bytes, plaintext: bytes, aad: bytes) -> bytes:
    return sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, aad, nonce, key)


def aead_open(key: bytes, nonce: bytes, ciphertext: bytes, aad: bytes) -> bytes:
    """Raises nacl.exceptions.CryptoError if authentication fails."""
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(ciphertext, aad, nonce, key)


def hkdf_sha256(ikm: bytes, info: str, length: int = 32, salt: bytes = b"") -> bytes:
    """HKDF-SHA256 (RFC 5869): extract then expand, using the stdlib hmac."""
    prk = hmac.new(salt or b"\x00" * 32, ikm, hashlib.sha256).digest()
    out, t, i = b"", b"", 1
    while len(out) < length:
        t = hmac.new(prk, t + utf8(info) + bytes([i]), hashlib.sha256).digest()
        out += t
        i += 1
    return out[:length]


def ed25519_public_key(seed: bytes) -> bytes:
    return bytes(SigningKey(seed).verify_key)


def signing_message(kind: SigKind, obj: dict[str, Any], ver: int = 1) -> bytes:
    rest = {k: v for k, v in obj.items() if k != "sig"}
    return utf8(f"strandbox/v{ver}/{kind}\n") + canonical_bytes(rest)


def sign_object(kind: SigKind, obj: dict[str, Any], seed: bytes, ver: int = 1) -> dict[str, Any]:
    sig = SigningKey(seed).sign(signing_message(kind, obj, ver)).signature
    return {**obj, "sig": b64(sig)}


def verify_object(kind: SigKind, obj: dict[str, Any], pub: bytes, ver: int = 1) -> bool:
    sig = obj.get("sig")
    if not isinstance(sig, str):
        return False
    try:
        s = from_b64(sig)
        if len(s) != 64:
            return False
        VerifyKey(pub).verify(signing_message(kind, obj, ver), s)
        return True
    except (BadSignatureError, ValueError, TypeError):
        return False
