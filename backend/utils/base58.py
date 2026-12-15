"""Ids as the API spells them: a UUID's 16 bytes in base58, about 22
characters, none of them easy to misread."""

from uuid import UUID
import base58


def encode_uuid(uuid: UUID):
    """`uuid` as the API spells it."""
    return base58.b58encode(uuid.bytes).decode('ascii')


def decode_uuid(b58: str):
    """The UUID an encoded id names. `ValueError` for a string that isn't
    one: a route that doesn't catch it answers 500, not 404."""
    return UUID(bytes=base58.b58decode(b58))


def decode_uuids(b58s: list[str]):
    """`decode_uuid` of each."""
    return [decode_uuid(b58) for b58 in b58s]
