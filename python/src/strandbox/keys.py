"""Identity, device key, recovery key, KEK, identity.enc, list key (age), fingerprint."""

import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import pyrage
from mnemonic import Mnemonic

from .encoding import b32, b64, from_b64, utf8
from .ids import device_id_from_pub, member_id_from_pub
from .jcs import canonical_bytes
from .primitives import (
    KEY_LEN,
    XNONCE_LEN,
    aead_open,
    aead_seal,
    ed25519_public_key,
    hkdf_sha256,
    random_bytes,
    sha256,
    sign_object,
    verify_object,
)

_BIP39 = Mnemonic("english")


@dataclass(frozen=True)
class MemberIdentity:
    age_identity: str  # secret
    age_recipient: str
    ed_seed: bytes  # secret
    ed_pub: bytes
    member_id: str

    def __repr__(self) -> str:  # never a secret in logs
        return f"MemberIdentity(member_id={self.member_id!r})"


def identity_from_secrets(age_identity: str, ed_seed: bytes) -> MemberIdentity:
    if not age_identity.startswith("AGE-SECRET-KEY-1"):
        raise ValueError("only age X25519 identities are accepted")
    ident = pyrage.x25519.Identity.from_str(age_identity)
    pub = ed25519_public_key(ed_seed)
    return MemberIdentity(age_identity, str(ident.to_public()), ed_seed, pub, member_id_from_pub(pub))


def generate_identity() -> MemberIdentity:
    return identity_from_secrets(str(pyrage.x25519.Identity.generate()), random_bytes(32))


@dataclass(frozen=True)
class DeviceKey:
    seed: bytes
    pub: bytes
    device_id: str

    def __repr__(self) -> str:
        return f"DeviceKey(device_id={self.device_id!r})"


def device_from_seed(seed: bytes) -> DeviceKey:
    pub = ed25519_public_key(seed)
    return DeviceKey(seed, pub, device_id_from_pub(pub))


def generate_device() -> DeviceKey:
    return device_from_seed(random_bytes(32))


# ------------------------------------------------------------------ recovery key / KEK


def generate_recovery_key() -> bytes:
    return random_bytes(32)


def recovery_key_to_phrase(k: bytes) -> str:
    if len(k) != 32:
        raise ValueError("recovery key: 32 bytes expected")
    return _BIP39.to_mnemonic(k)


def recovery_key_from_phrase(phrase: str) -> bytes:
    words = " ".join(phrase.strip().lower().split())
    if not _BIP39.check(words):
        raise ValueError("invalid recovery phrase")
    k = bytes(_BIP39.to_entropy(words))
    if len(k) != 32:
        raise ValueError("recovery phrase: 24 words expected")
    return k


PRF_SALT = sha256(utf8("strandbox/v1/identity"))


def kek_from_prf(prf_output: bytes) -> bytes:
    if len(prf_output) < 32:
        raise ValueError("PRF output too short")
    return hkdf_sha256(prf_output, "strandbox/v1/kek")


def kek_from_recovery(recovery_key: bytes) -> bytes:
    return hkdf_sha256(recovery_key, "strandbox/v1/recovery-kek")


# ------------------------------------------------------------------ identity.enc


def _wrap_aad(kind: str, credential_id: str | None = None) -> bytes:
    return utf8(f"strandbox/v1/identity-wrap\n{kind}\n{credential_id or ''}")


_BODY_AAD = utf8("strandbox/v1/identity")


def bundle_of(ident: MemberIdentity, lists: list[dict[str, str]] | None = None) -> dict[str, Any]:
    return {
        "v": 1,
        "age_identity": ident.age_identity,
        "ed25519_seed": b64(ident.ed_seed),
        "lists": lists or [],
    }


def seal_identity(bundle: dict[str, Any], prfs: list[tuple[str, bytes]], recovery_key: bytes) -> dict[str, Any]:
    dek = random_bytes(KEY_LEN)
    nonce = random_bytes(XNONCE_LEN)
    wraps: list[dict[str, Any]] = []
    for cred_id, prf in prfs:
        n = random_bytes(XNONCE_LEN)
        ct = aead_seal(kek_from_prf(prf), n, dek, _wrap_aad("prf", cred_id))
        wraps.append({"kind": "prf", "credential_id": cred_id, "nonce": b64(n), "ct": b64(ct)})
    rn = random_bytes(XNONCE_LEN)
    rct = aead_seal(kek_from_recovery(recovery_key), rn, dek, _wrap_aad("recovery"))
    wraps.append({"kind": "recovery", "nonce": b64(rn), "ct": b64(rct)})
    body = aead_seal(dek, nonce, canonical_bytes(bundle), _BODY_AAD)
    return {"v": 1, "nonce": b64(nonce), "ct": b64(body), "wraps": wraps}


def _open_with_dek(f: dict[str, Any], dek: bytes) -> dict[str, Any]:
    b = json.loads(aead_open(dek, from_b64(f["nonce"]), from_b64(f["ct"]), _BODY_AAD))
    if b.get("v") != 1:
        raise ValueError("identity bundle: unknown version")
    return b


def unseal_identity_with_recovery(f: dict[str, Any], recovery_key: bytes) -> tuple[dict[str, Any], bytes]:
    """Returns (bundle, dek). The DEK is secret: keep it in memory only, to add a passkey wrap."""
    if f.get("v") != 1:
        raise ValueError("identity.enc: unknown version")
    w = next((x for x in f["wraps"] if x["kind"] == "recovery"), None)
    if w is None:
        raise ValueError("no recovery wrap")
    kek = kek_from_recovery(recovery_key)
    dek = aead_open(kek, from_b64(w["nonce"]), from_b64(w["ct"]), _wrap_aad("recovery"))
    return _open_with_dek(f, dek), dek


def unseal_identity_with_prf(f: dict[str, Any], credential_id: str, prf_output: bytes) -> tuple[dict[str, Any], bytes]:
    """Returns (bundle, dek). The DEK is secret: keep it in memory only, to add a passkey wrap."""
    if f.get("v") != 1:
        raise ValueError("identity.enc: unknown version")
    w = next(
        (x for x in f["wraps"] if x["kind"] == "prf" and x.get("credential_id") == credential_id),
        None,
    )
    if w is None:
        raise ValueError("no wrap for this passkey")
    kek = kek_from_prf(prf_output)
    dek = aead_open(kek, from_b64(w["nonce"]), from_b64(w["ct"]), _wrap_aad("prf", credential_id))
    return _open_with_dek(f, dek), dek


def open_identity_with_recovery(f: dict[str, Any], recovery_key: bytes) -> dict[str, Any]:
    return unseal_identity_with_recovery(f, recovery_key)[0]


def open_identity_with_prf(f: dict[str, Any], credential_id: str, prf_output: bytes) -> dict[str, Any]:
    return unseal_identity_with_prf(f, credential_id, prf_output)[0]


def add_prf_wrap(f: dict[str, Any], dek: bytes, credential_id: str, prf_output: bytes) -> dict[str, Any]:
    """Copy of the file with a passkey wrap of `dek`; the bundle and the other wraps are kept as they are.

    A wrap of the same credential is replaced in place (one passkey can give another PRF output on another client).
    """
    if f.get("v") != 1:
        raise ValueError("identity.enc: unknown version")
    if not credential_id:
        raise ValueError("a passkey wrap needs a credential id")
    try:
        _open_with_dek(f, dek)
    except Exception:
        raise ValueError("this key does not open this identity file") from None
    n = random_bytes(XNONCE_LEN)
    ct = aead_seal(kek_from_prf(prf_output), n, dek, _wrap_aad("prf", credential_id))
    w = {"kind": "prf", "credential_id": credential_id, "nonce": b64(n), "ct": b64(ct)}
    wraps = [dict(x) for x in f["wraps"]]
    same = next(
        (i for i, x in enumerate(wraps) if x["kind"] == "prf" and x.get("credential_id") == credential_id),
        None,
    )
    if same is not None:
        wraps[same] = w
    else:
        rec = next((i for i, x in enumerate(wraps) if x["kind"] != "prf"), len(wraps))
        wraps.insert(rec, w)
    return {**f, "wraps": wraps}


def remove_wrap(f: dict[str, Any], credential_id: str) -> dict[str, Any]:
    """Copy of the file without the passkey wrap of `credential_id`. The recovery wrap cannot be removed."""
    if f.get("v") != 1:
        raise ValueError("identity.enc: unknown version")

    def match(x: dict[str, Any]) -> bool:
        return x["kind"] == "prf" and x.get("credential_id") == credential_id

    if not any(match(x) for x in f["wraps"]):
        raise ValueError("no wrap for this passkey")
    wraps = [dict(x) for x in f["wraps"] if not match(x)]
    if not wraps:
        raise ValueError("cannot remove the last way to unlock this identity")
    return {**f, "wraps": wraps}


def identity_from_bundle(b: dict[str, Any]) -> MemberIdentity:
    return identity_from_secrets(b["age_identity"], from_b64(b["ed25519_seed"]))


# ------------------------------------------------------------------ list key


def generate_list_key() -> bytes:
    return random_bytes(KEY_LEN)


def wrap_list_key(
    wrapper: MemberIdentity,
    recipient_member_id: str,
    recipient_age: str,
    list_id: str,
    epoch: int,
    key: bytes,
) -> bytes:
    env = sign_object(
        "listkey",
        {
            "v": 1,
            "list_id": list_id,
            "epoch": epoch,
            "member": recipient_member_id,
            "by": wrapper.member_id,
            "key": b64(key),
        },
        wrapper.ed_seed,
    )
    return pyrage.encrypt(canonical_bytes(env), [pyrage.x25519.Recipient.from_str(recipient_age)])


def unwrap_list_key(
    me: MemberIdentity,
    data: bytes,
    list_id: str,
    epoch: int,
    resolve_pub: Callable[[str], bytes | None],
) -> bytes:
    ident = pyrage.x25519.Identity.from_str(me.age_identity)
    env = json.loads(pyrage.decrypt(data, [ident]))
    if (
        env.get("v") != 1
        or env.get("list_id") != list_id
        or env.get("epoch") != epoch
        or env.get("member") != me.member_id
    ):
        raise ValueError("inconsistent list-key envelope")
    pub = resolve_pub(env.get("by", ""))
    if pub is None or not verify_object("listkey", env, pub):
        raise ValueError("invalid list-key envelope signature")
    key = from_b64(env["key"])
    if len(key) != KEY_LEN:
        raise ValueError("list key: invalid length")
    return key


def fingerprint(ed_pub: bytes, age_recipient: str) -> list[str]:
    h = sha256(utf8(f"strandbox/v1/fingerprint\n{b64(ed_pub)}\n{age_recipient}"))
    bits = int.from_bytes(h[:9], "big") >> 6
    return [_BIP39.wordlist[(bits >> (11 * i)) & 2047] for i in range(5, -1, -1)]


# ------------------------------------------------------------------ format v2: tagged hashes, epoch ids, keys


def h2(tag: str, obj: Any) -> bytes:
    """H2(tag, obj) = SHA-256("strandbox/v2/<tag>\\n" || JCS(obj))."""
    return sha256(utf8(f"strandbox/v2/{tag}\n") + canonical_bytes(obj))


def key_id(key: bytes) -> str:
    return "k_" + b32(sha256(utf8("strandbox/v2/key-id\n") + key)[:10])


def _epoch_id(desc: dict[str, Any]) -> str:
    return "e_" + b32(h2("epoch", desc)[:20])


def genesis_epoch_id(list_id: str) -> str:
    return _epoch_id({"kind": "genesis", "list_id": list_id})


def rotate_epoch_id(list_id: str, parent: str, entry: str) -> str:
    """Epoch created by a rotate entry: `entry` is the line hash of the entry."""
    return _epoch_id({"entry": entry, "kind": "rotate", "list_id": list_id, "parent": parent})


def merge_epoch_id(list_id: str, parents: list[str]) -> str:
    """Merge epoch: depends only on the sorted parents."""
    return _epoch_id({"kind": "merge", "list_id": list_id, "parents": sorted(parents)})


def genesis_prev_v2(kind: str, list_id: str, device_id: str) -> str:
    return sha256(utf8(f"strandbox/v2/{kind}\n{list_id}\n{device_id}")).hex()


def wrap_epoch_key(
    wrapper: MemberIdentity, recipient_member_id: str, recipient_age: str, list_id: str, epoch: str, key: bytes
) -> bytes:
    env = sign_object(
        "listkey",
        {
            "v": 2,
            "list_id": list_id,
            "epoch": epoch,
            "kid": key_id(key),
            "member": recipient_member_id,
            "by": wrapper.member_id,
            "key": b64(key),
        },
        wrapper.ed_seed,
        2,
    )
    return pyrage.encrypt(canonical_bytes(env), [pyrage.x25519.Recipient.from_str(recipient_age)])


class UnknownWrapperError(ValueError):
    """The envelope's signer is not known (yet): the key file may be read again later (FORMAT.md § 8.7)."""

    def __init__(self) -> None:
        super().__init__("unknown list-key envelope signer")


def unwrap_epoch_key(
    me: MemberIdentity,
    data: bytes,
    list_id: str,
    epoch: str,
    kid: str,
    resolve_pub: Callable[[str], bytes | None],
) -> tuple[bytes, str]:
    """Decrypts and checks everything except the wrapper's membership (returned for the caller to check)."""
    ident = pyrage.x25519.Identity.from_str(me.age_identity)
    env = json.loads(pyrage.decrypt(data, [ident]))
    if (
        env.get("v") != 2
        or env.get("list_id") != list_id
        or env.get("epoch") != epoch
        or env.get("kid") != kid
        or env.get("member") != me.member_id
    ):
        raise ValueError("inconsistent list-key envelope")
    by = env.get("by")
    if not isinstance(by, str):
        raise ValueError("invalid list-key envelope signature")
    pub = resolve_pub(by)
    if pub is None:
        raise UnknownWrapperError()
    if not verify_object("listkey", env, pub, 2):
        raise ValueError("invalid list-key envelope signature")
    key = from_b64(env["key"])
    if len(key) != KEY_LEN or key_id(key) != env["kid"]:
        raise ValueError("list key: key id mismatch")
    return key, by
