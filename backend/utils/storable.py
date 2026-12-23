"""Text as Postgres can hold it."""

from typing import Any

REPLACEMENT = "\ufffd"
"""What a reader shows for a character it cannot: `�`."""


def storable(value: Any) -> Any:
    """`value` with every character no `text` or `jsonb` column takes, in it
    or anywhere inside its lists and dicts, replaced by `�`.

    There are two. U+0000, which a C program prints by printing a string's
    terminator; and half of a surrogate pair, which JavaScript makes by
    cutting an emoji in two. Applied where a client's text comes in, since a
    request that fails on one is a request the client sends again for ever.
    """
    if isinstance(value, str):
        text = value.replace("\x00", REPLACEMENT)
        try:
            text.encode()
        except UnicodeEncodeError:
            # A pair written as two halves is joined; a half alone is replaced.
            text = text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
        return text
    if isinstance(value, dict):
        return {storable(key): storable(one) for key, one in value.items()}
    if isinstance(value, list):
        return [storable(one) for one in value]
    return value
