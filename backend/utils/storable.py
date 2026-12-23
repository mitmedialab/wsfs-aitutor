"""What a client sends, as Postgres can hold it."""

import math
from typing import Any

REPLACEMENT = "\ufffd"
"""What a reader shows for a character it cannot: `�`."""

DEEPEST = 200
"""Lists and dicts inside one another that are kept. A chart's description has
some thirty. Python gives up walking them at about a thousand."""


def storable(value: Any, *, deep: int = 0) -> Any:
    """`value` with every character no `text` or `jsonb` column takes, in it
    or anywhere inside its lists and dicts, replaced by `�`.

    There are two. U+0000, which a C program prints by printing a string's
    terminator; and half of a surrogate pair (`with_whole_characters`). And
    `None` for NaN and the infinities, which JSON has no word for and Python
    writes all the same: it is what JavaScript writes for them; and for what
    lies more than `DEEPEST` lists and dicts down. Applied where
    a client's text comes in, since a request that fails on one is a request
    the client sends again for ever.
    """
    if isinstance(value, str):
        return with_whole_characters(value.replace("\x00", REPLACEMENT))
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict | list) and deep == DEEPEST:
        return None
    if isinstance(value, dict):
        return {storable(key): storable(one, deep=deep + 1) for key, one in value.items()}
    if isinstance(value, list):
        return [storable(one, deep=deep + 1) for one in value]
    return value


def with_whole_characters(text: str) -> str:
    """`text` with each half of a surrogate pair, which JavaScript makes by
    cutting an emoji in two, joined to its other half or replaced by `�`."""
    try:
        text.encode()
    except UnicodeEncodeError:
        return text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
    return text
