"""members/<id>.json and list.json."""

import re
from typing import Any

from .encoding import b64, from_b64, utf8
from .ids import device_id_from_pub, member_id_from_pub
from .keys import DeviceKey, MemberIdentity, key_id
from .log import is_b64, is_int
from .primitives import XNONCE_LEN, aead_open, aead_seal, random_bytes, sign_object, verify_object
from .v3 import email_digest


def build_member_doc(
    ident: MemberIdentity, accounts: list[dict[str, str]], devices: list[dict[str, str]], v: int = 2
) -> dict[str, Any]:
    """Version 2 (digests) when `v` is 2, version 1 (v2 mode only) otherwise."""
    return sign_object(
        "member",
        {
            "v": v,
            "accounts": accounts,
            "age_recipient": ident.age_recipient,
            "ed25519_pub": b64(ident.ed_pub),
            "devices": devices,
        },
        ident.ed_seed,
    )


def digest_account(list_id: str, a: dict[str, str]) -> dict[str, str]:
    """A declared account in version 2 form: the email (if any) replaced by its digest."""
    h = a["email_h"] if "email_h" in a else email_digest(list_id, a["email"])
    return {"provider": a["provider"], "account_id": a["account_id"], "email_h": h}


def device_entry(d: DeviceKey, added: str) -> dict[str, str]:
    return {"device_id": d.device_id, "ed25519_pub": b64(d.pub), "added": added}


# An age X25519 recipient: "age1" + 58 bech32 characters. The bech32 alphabet has no "1", so other
# recipient kinds (whose prefix contains a second "1", e.g. "age1pq1…") never match.
AGE_X25519_RECIPIENT = re.compile(r"age1[02-9ac-hj-np-z]{58}")


def validate_member_doc(d: Any, expected_id: str) -> dict[str, Any]:
    if not isinstance(d, dict):
        raise ValueError("object expected")
    v = d.get("v")
    if isinstance(v, bool) or v not in (1, 2):
        raise ValueError("unknown version")
    if not is_b64(d.get("ed25519_pub"), 32):
        raise ValueError("invalid ed25519_pub")
    pub = from_b64(d["ed25519_pub"])
    if member_id_from_pub(pub) != expected_id:
        raise ValueError("member-id ≠ hash of the public key")
    ar = d.get("age_recipient")
    if not isinstance(ar, str) or not AGE_X25519_RECIPIENT.fullmatch(ar):
        raise ValueError("invalid age_recipient")
    accounts = d.get("accounts")
    if not isinstance(accounts, list):
        raise ValueError("invalid accounts")
    for a in accounts:
        if v == 1:
            ok = isinstance(a, dict) and isinstance(a.get("email"), str)
        else:
            ok = isinstance(a, dict) and set(a) == {"account_id", "email_h", "provider"} and is_b64(a["email_h"], 32)
        if not ok or not isinstance(a.get("provider"), str) or not isinstance(a.get("account_id"), str):
            raise ValueError("invalid account")
    devices = d.get("devices")
    if not isinstance(devices, list):
        raise ValueError("invalid devices")
    for dv in devices:
        if not isinstance(dv, dict) or not is_b64(dv.get("ed25519_pub"), 32):
            raise ValueError("invalid device")
        if not isinstance(dv.get("added"), str):
            raise ValueError("invalid device")
        if device_id_from_pub(from_b64(dv["ed25519_pub"])) != dv.get("device_id"):
            raise ValueError("device_id ≠ hash of the public key")
    if not verify_object("member", d, pub):
        raise ValueError("invalid signature")
    return d


def _name_aad(list_id: str) -> bytes:
    return utf8(f"strandbox/v2/list-name\n{list_id}")


def build_manifest(
    creator: MemberIdentity,
    list_id: str,
    created: str,
    name: str,
    key: bytes,
    app_id: str,
    app_schema: int,
    nonce: bytes | None = None,
    v: int = 3,
) -> dict[str, Any]:
    """`key` is a key of the genesis epoch."""
    n = nonce if nonce is not None else random_bytes(XNONCE_LEN)
    ct = aead_seal(key, n, utf8(name), _name_aad(list_id))
    return sign_object(
        "list",
        {
            "v": v,
            "format": "strandbox",
            "app": {"id": app_id, "schema": app_schema},
            "list_id": list_id,
            "creator": creator.member_id,
            "created": created,
            "name": {"kid": key_id(key), "nonce": b64(n), "ct": b64(ct)},
        },
        creator.ed_seed,
        2,
    )


def manifest_version(m: Any) -> int:
    """Format version of a list.json, or an error if it is not a Strandbox manifest."""
    if not isinstance(m, dict) or m.get("format") != "strandbox":
        raise ValueError("list.json: unknown format")
    if m.get("v") not in (1, 2, 3) or isinstance(m.get("v"), bool):
        raise ValueError(f"list.json: unsupported format version ({m.get('v')})")
    return m["v"]


def parse_manifest(m: Any) -> dict[str, Any]:
    """Checks shape and version (v2 and v3; v1 lists go through the read-only v1 reader)."""
    v = manifest_version(m)
    if v == 1:
        raise ValueError(f"list.json: format version {v} is read-only, open it with the v1 reader")
    n = m.get("name")
    if (
        not isinstance(m.get("list_id"), str)
        or not isinstance(m.get("creator"), str)
        or not isinstance(n, dict)
        or not isinstance(n.get("kid"), str)
    ):
        raise ValueError("invalid list.json")
    a = m.get("app")
    if not isinstance(a, dict) or not isinstance(a.get("id"), str) or not is_int(a.get("schema"), 1):
        raise ValueError("list.json: invalid app field")
    return m


class UnsupportedAppError(ValueError):
    def __init__(self, found: dict[str, Any], app_id: str, app_schema: int):
        self.found = found
        if found["id"] != app_id:
            msg = f'unknown application: the list is of type "{found["id"]}", this client handles "{app_id}"'
        else:
            msg = (
                f'unsupported schema for "{app_id}": the list uses schema {found["schema"]}, '
                f"this client handles schema {app_schema}"
            )
        super().__init__(msg)


def assert_app_supported(m: dict[str, Any], app_id: str, app_schema: int) -> None:
    """Kernel check: refuses a list whose application or schema is not the client's."""
    if m["app"]["id"] != app_id or m["app"]["schema"] != app_schema:
        raise UnsupportedAppError(m["app"], app_id, app_schema)


def verify_manifest(m: dict[str, Any], creator_pub: bytes) -> bool:
    return verify_object("list", m, creator_pub, 2)


def decrypt_list_name(m: dict[str, Any], key: bytes) -> str:
    n = m["name"]
    return aead_open(key, from_b64(n["nonce"]), from_b64(n["ct"]), _name_aad(m["list_id"])).decode()
