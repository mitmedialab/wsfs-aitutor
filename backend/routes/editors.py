"""Which editors of their own this deployment offers: `EDITORS`.

OPTIONAL, like Desmos and the call. Unset (or `all`), every editor is
offered, as before there was a list. Set, it is a comma-separated list of
names from `NAMES`, and a file whose editor is not on it opens as text:
`EDITORS=notebook` is a programming course's notebooks and code, and
`EDITORS=` (empty) is code alone. A name not in `NAMES` is ignored.

NOTHING ABOUT THE FILES CHANGES. Every one of these editors is a view of a
file's text (`frontend/src/lib/documents/README.md`), so a `.board` in
a deployment without boards is still a file, kept and versioned, that opens
in the text editor, and the tutor reads it as text. The list decides only
what the page offers to draw, so it is told to the page with every
workspace it opens (`DefaultWorkspaceForActivity.Response.editors`), and
the page loads no editor it was not offered (`views.ts`).
"""

from __future__ import annotations

import logging
import os

logger = logging.getLogger(__name__)

NAMES = ("board", "notebook", "deck", "beat", "circuit", "molecule", "reading", "matrix", "json", "markdown")
"""Every name an `EDITORS` list may hold: the page's views (`VIEWS` in
`frontend/src/lib/documents/views.ts`), and what is drawn beside a file's
text (`BESIDE` there): `json`, the tree of a `.tree.json` file, and
`markdown`, the preview of a `.md` file."""


def parse(value: str | None) -> list[str] | None:
    """The editors `value` (an `EDITORS` setting) offers, in `NAMES`' order;
    None, every one, when it is unset or `all`."""
    if value is None or value.strip().lower() == "all":
        return None
    asked = {name.strip().lower() for name in value.split(",") if name.strip()}
    unknown = sorted(asked - set(NAMES))
    if unknown:
        logger.warning("EDITORS names editors there are none of, ignored: %s", ", ".join(unknown))
    return [name for name in NAMES if name in asked]


def offered() -> list[str] | None:
    """The editors this deployment offers, from `EDITORS` as it is now; None for every one."""
    return parse(os.environ.get("EDITORS"))


def offers(name: str) -> bool:
    """Whether this deployment offers the editor `name`."""
    names = offered()
    return names is None or name in names
