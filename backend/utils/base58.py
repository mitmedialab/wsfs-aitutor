from uuid import UUID
import base58


def encode_uuid(uuid: UUID):
    return base58.b58encode(uuid.bytes).decode('ascii')


def decode_uuid(b58: str):
    return UUID(bytes=base58.b58decode(b58))


def decode_uuids(b58s: list[str]):
    return [decode_uuid(b58) for b58 in b58s]
