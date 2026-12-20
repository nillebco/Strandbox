"""The agent secret: an agent member's identity and device key as one string (docs/proposals/0007-python-agent.md § 1).

    sbagent1_<base64url, no padding, of JCS({"v": 1, "age_identity", "ed25519_seed", "device_seed"})>

A local client serialization, not part of the file format. It is meant for an environment variable filled by a
secret manager (`STRANDBOX_AGENT_KEY`) and is never written to disk by Strandbox. Errors never echo the input.
"""

from __future__ import annotations

import base64
import binascii
import json
from dataclasses import dataclass

from .encoding import b64, from_b64
from .jcs import canonical_bytes
from .keys import DeviceKey, MemberIdentity, device_from_seed, generate_device, generate_identity, identity_from_secrets

PREFIX = "sbagent1_"
_FIELDS = {"v", "age_identity", "ed25519_seed", "device_seed"}


class AgentSecretError(ValueError):
    pass


@dataclass(frozen=True)
class AgentSecret:
    identity: MemberIdentity
    device: DeviceKey

    def __repr__(self) -> str:  # never a secret in logs
        return f"AgentSecret(member_id={self.identity.member_id!r}, device_id={self.device.device_id!r})"

    __str__ = __repr__


def generate_agent_secret() -> AgentSecret:
    return AgentSecret(generate_identity(), generate_device())


def encode_agent_secret(s: AgentSecret) -> str:
    obj = {
        "v": 1,
        "age_identity": s.identity.age_identity,
        "ed25519_seed": b64(s.identity.ed_seed),
        "device_seed": b64(s.device.seed),
    }
    return PREFIX + base64.urlsafe_b64encode(canonical_bytes(obj)).decode("ascii").rstrip("=")


def decode_agent_secret(text: str) -> AgentSecret:
    t = text.strip()
    if not t.startswith(PREFIX):
        raise AgentSecretError("STRANDBOX_AGENT_KEY is not a Strandbox agent key (expected sbagent1_…)")
    body = t[len(PREFIX) :]
    try:
        raw = base64.urlsafe_b64decode(body + "=" * (-len(body) % 4))
        obj = json.loads(raw)
    except (binascii.Error, ValueError):
        raise AgentSecretError("STRANDBOX_AGENT_KEY is damaged (not valid base64url JSON)") from None
    if not isinstance(obj, dict) or set(obj) != _FIELDS or obj.get("v") != 1:
        raise AgentSecretError("STRANDBOX_AGENT_KEY: unsupported content or version")
    try:
        ed_seed = from_b64(obj["ed25519_seed"])
        dev_seed = from_b64(obj["device_seed"])
        if len(ed_seed) != 32 or len(dev_seed) != 32:
            raise ValueError
        identity = identity_from_secrets(obj["age_identity"], ed_seed)
    except Exception:  # noqa: BLE001 (any failure of the key material: one message, no chained details)
        raise AgentSecretError("STRANDBOX_AGENT_KEY: invalid key material") from None
    return AgentSecret(identity, device_from_seed(dev_seed))
