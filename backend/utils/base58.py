"""Ids as the API spells them: a UUID's 16 bytes in base58, about 22
characters, none of them easy to misread."""

from uuid import UUID
import base58


def encode_uuid(uuid: UUID):
    """`uuid` as the API spells it."""
    return base58.b58encode(uuid.bytes).decode('ascii')


class NotAnId(ValueError):
    """A string that names no id. A route that doesn't catch it answers 404
    (`main.py`), as it would for an id that names nothing."""


def decode_uuid(b58: str):
    """The UUID an encoded id names; `NotAnId` (a `ValueError`) for a string
    that isn't one."""
    try:
        return UUID(bytes=base58.b58decode(b58))
    except ValueError as reason:
        raise NotAnId(f"{b58!r} is not an id") from reason


def decode_uuids(b58s: list[str]):
    """`decode_uuid` of each."""
    return [decode_uuid(b58) for b58 in b58s]
