"""The whiteboard: how the tutor reads one, and the graph it can show.

A BOARD IS A STRUCTURED DOCUMENT, read and changed with the document's tools
(`document.py`): `read_file`, `view_document`, `edit_document`. What sets it
apart is that its file is the drawing tool's own records, which say nothing to
a reader. So its text is the list of its items its editor makes
(`frontend/src/lib/editors/whiteboard/operations.ts`), and an edit to that
list is made on the board there.

Here is what a tutor is told about that list (`FORMAT`, and `CHANGES` when it
may change it), how a question describes a board (`brief`, `describe_board`),
and `show_graph`, offered with a board on screen: a live graph in the chat,
which the student can put on their board.
"""

from __future__ import annotations

import json
from typing import Any

from llms.providers.base import Tool

from .kit import Kit

FORMAT = """\
- board (a whiteboard, a shared canvas they write and draw on by hand): \
{viewport, items: [{id, type, x, y, w, h, color, by, ...}]}. viewport is what \
they were looking at. By type, an item also has: math {latex}; note (sticky), \
text, rect, ellipse {text}; arrow {from, to: item ids, text}; steps {steps: \
[{id, latex, why}]}; numberline {min, max, step, variable, points: [{id, x, \
open, label}], intervals: [{id, from, to, fromOpen, toOpen}]}; desmos (a live \
graph) {title, expressions: [{id, latex, hidden, sliderBounds: {min, max, \
step}}], viewport: {xmin, xmax, ymin, ymax}}; image {caption}. ink is \
handwriting: only the picture shows it, so read that carefully; it comes with \
the question. Each line of steps after the first has "check", the checker's \
verdict against the line before: ✓, ✗ with what is wrong ("loses a solution: \
x = 0"), ⚠ (follows, but adds a solution or holds only where defined), or ? \
(it could not tell: check it yourself). The first ✗ is where their work first \
goes wrong; ✓ is a numeric check against the line before, and says no more \
than that. An open point or end is not included; a null end runs off the \
line."""
"""How to read a board: one of the document's `FORMATS`."""

CHANGES = """\
To change a board, edit its items, each named by its id: \
`items[shape:a1].latex`, `items[shape:a1].steps[2].why`, never by number.
- Add with insert into `items`: {"type": "math", "latex": "x = 2", "near": \
"shape:a1", "side": "below"}. `near` an item's id with `side` (right, below, \
left, above), or x and y; with neither it goes in clear space. An image's \
`image` is a figure id from run_python. Desmos latex is y=x^2, f(x)=\\sin(x), \
a=1 (a slider), (1,2).
- Use math for formulas and note for short comments, next to what they are \
about. Never cover the student's work, and remove it only if they ask. Add a \
little at a time.
- To show a method, add steps with your lines and reasons: the student sees \
each checked. To rewrite steps, points, intervals or expressions, set the \
whole list, giving the id of each one you keep. For inequalities and intervals, add a numberline.
- You get back the items you changed, with their ids."""
"""How to change a board, for a tutor that may."""

_EXPRESSION = {
    "type": "object",
    "properties": {
        "id": {"type": "string", "description": "Stable id, to change it later."},
        "latex": {
            "type": "string",
            "description": "Desmos LaTeX: y=x^2, f(x)=\\sin(x), a=1 (a slider), (1,2) (a point), y=f'(a)(x-a)+f(a).",
        },
        "color": {"type": "string", "description": "A CSS color, e.g. #c74440."},
        "hidden": {"type": "boolean"},
        "sliderBounds": {
            "type": "object",
            "properties": {
                "min": {"type": "string"},
                "max": {"type": "string"},
                "step": {"type": "string"},
            },
        },
    },
    "required": ["latex"],
}

_VIEWPORT = {
    "type": "object",
    "description": "The part of the plane to show.",
    "properties": {
        "xmin": {"type": "number"},
        "xmax": {"type": "number"},
        "ymin": {"type": "number"},
        "ymax": {"type": "number"},
    },
    "required": ["xmin", "xmax", "ymin", "ymax"],
}

GRAPH_SYSTEM = """\
- show_graph: an interactive Desmos graph in the chat. Use it when a picture \
builds intuition (a function and its derivative, a tangent line, a Riemann \
sum, a slider for a parameter). The student can drag sliders and add it to \
their board.

Write math in the chat with LaTeX between $...$ (inline) or $$...$$ \
(display). A graph, or a line on the board, often says it better than a \
paragraph.\
"""
"""What a tutor is told about graphs, with every question that has a board on
screen."""

GRAPH_KIT = Kit(
    system=GRAPH_SYSTEM,
    tools=(
        Tool(
            name="show_graph",
            description="Show an interactive Desmos graph in the chat. The student can move sliders, and add it to their board with one click.",
            input_schema={
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "A few words saying what it shows."},
                    "expressions": {"type": "array", "items": _EXPRESSION},
                    "viewport": _VIEWPORT,
                },
                "required": ["expressions"],
            },
        ),
    ),
)
"""`show_graph`: carried out on the server, where there is nothing to do but
say it was shown. The browser draws the graph from the call itself."""


MOST_BOARD_CHARACTERS = 30_000
"""How much of a board's items `read_file` answers with, in characters: under
the 32,000 the tool loop keeps of any result, so that it says it was cut."""


def describe_board(path: str, summary: dict[str, Any]) -> str:
    """What `read_file` answers with: every item on the board, as the
    question carried it. Named by its whole path, as the question lists it:
    two boards on screen may share a name."""
    body = json.dumps(summary, ensure_ascii=False, separators=(",", ":"))
    if len(body) > MOST_BOARD_CHARACTERS:
        body = body[:MOST_BOARD_CHARACTERS] + "…(cut: the board has more items than fit here)"
    return (
        f"The whiteboard `{path or 'the board'}` as it was when they asked. "
        f"Everything on it (viewport = what they were looking at):\n"
        f"```json\n{body}\n```"
    )


def brief(summary: dict[str, Any]) -> str:
    """What the question says of a board: how many items of each kind, most
    first -- "7 items: 3 ink (handwriting: only the picture shows it), 2
    math, 1 note, 1 steps" -- or that it is empty."""
    items = summary.get("items") if isinstance(summary, dict) else None
    kinds: dict[str, int] = {}
    for item in items if isinstance(items, list) else []:
        kind = str(item.get("type") or "item") if isinstance(item, dict) else "item"
        kinds[kind] = kinds.get(kind, 0) + 1
    if not kinds:
        return "empty"
    total = sum(kinds.values())
    counts = ", ".join(
        f"{count} {kind}" + (" (handwriting: only the picture shows it)" if kind == "ink" else "")
        for kind, count in sorted(kinds.items(), key=lambda one: (-one[1], one[0]))
    )
    return f"{total} item{'' if total == 1 else 's'}: {counts}"


def show_graph(arguments: dict[str, Any]) -> dict[str, Any]:
    """`show_graph`, done: there is nothing to do but say so."""
    return {
        "ok": True,
        "text": "Shown to the student in the chat as an interactive Desmos graph. "
        "They can add it to their board.",
        "images": [],
        "data": None,
    }
