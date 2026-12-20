"""Encodings shared by the format (identical to the TypeScript side)."""

import base64


def utf8(s: str) -> bytes:
    return s.encode("utf-8")


def b64(b: bytes) -> str:
    """Standard RFC 4648 Base64 with padding."""
    return base64.b64encode(b).decode("ascii")


def from_b64(s: str) -> bytes:
    return base64.b64decode(s, validate=True)


def b32(b: bytes) -> str:
    """RFC 4648 Base32, lowercase, no padding."""
    return base64.b32encode(b).decode("ascii").rstrip("=").lower()
