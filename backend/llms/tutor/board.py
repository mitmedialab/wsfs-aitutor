"""The whiteboard kit: its tools, and how to read the board.

Offered with a question that has a board among its files on screen
(`UserQuery.files_on_screen`, `EditorView.kind` "board"), beside every other
kit (`briefing.py`) -- the document kit too, when a structured document is
on screen beside it. It says how to use a board and read what is on it --
never how to teach, or what the subject is: those are the course's to say.

The question says what is on each board, by kind (`brief`), and carries
small boards' items whole, and the picture of a board with handwriting on
it. The tutor reads the rest with `read_board` (`describe_board`, and the
picture taken when the person asked): see `screen.py`.

MORE THAN ONE BOARD CAN BE ON SCREEN, side by side. Every tool here that
acts on a board takes the board's path as `file_path`; without one, it means
the only board on screen, else the focused one, and otherwise it fails,
naming the boards it could mean (`screen.resolve_file_path`, and the same
rule in the browser).

The tools are carried out in two places:

  SERVER   `show_graph` -- nothing to do but say it was shown; the browser
           draws the graph from the call itself. `read_board` -- a board as
           the question carried it (`screen.ScreenContents`).
  BROWSER  everything else -- the board lives in the browser (tldraw, synced
           through its collaboration room). The call goes to the browser in
           the answer stream, and the answer waits for the browser to post the
           result back. See `Generations.start_with_tools`.

The tools that change the board (`CHANGE_TOOLS`) are offered only when the
tutor may change the student's work (`TutorSettings.changes`).
"""

from __future__ import annotations

import json
from typing import Any

from llms.providers.base import Tool

from .kit import Kit

SERVER_TOOLS = {"show_graph", "read_board"}

SYSTEM = """\
A WHITEBOARD IS ON THEIR SCREEN. It is a shared canvas: the student writes and \
draws on it by hand, and it can hold typeset math, sticky notes, live Desmos \
graphs, WORKED STEPS (lines of math, each checked automatically against the \
line before) and NUMBER LINES (points and intervals, each interval also \
written as an inequality and in interval notation). \
Each question lists the files on their screen, and says how many items of each \
kind are on each board. A small board's items come with it, as read_board \
gives them, and so does the picture of a board with handwriting: do not read \
again what came with the question. When more than one board is on their \
screen, name the one you mean with file_path in every board tool.
- read_board: the board as it was when they asked -- a description of every \
item on it (JSON, with each item's id, kind, position and content); with \
picture: true, also the picture of the board taken then. Handwriting (kind \
"ink") is only in the picture -- read it carefully.
- show_graph: an interactive Desmos graph in the chat. Use it when a picture \
builds intuition (a function and its derivative, a tangent line, a Riemann \
sum, a slider for a parameter). The student can drag sliders and add it to \
their board.
- view_board: the board as it is now, and a fresh picture of it (after you \
or they changed it).

Write math in the chat with LaTeX between $...$ (inline) or $$...$$ (display). \
Do not describe the ids, coordinates or JSON to the student; talk about what \
is on the board the way a person would ("your second line", "the graph"). A \
graph or a line on the board often says it better than a paragraph.

Worked steps and number lines:
- In the description, each line of a "steps" item has its LaTeX, its reason \
("why"), and "check": the checker's verdict against the line before -- ✓, \
✗ with what is wrong (e.g. "loses a solution: x = 0", "at x = 0: the line \
before is true, this is false"), ⚠ (follows, but adds a solution or holds \
only where defined), or ? (it could not tell -- then check it yourself). \
The first ✗ is where their work first goes wrong. Do not trust ✓ past what \
it says -- it checks each step numerically, against the line before only.
- A "numberline" item shows points (open = not included) and intervals \
(from/to, null for a ray running off that end).\
"""
"""What a tutor is told about boards, with every question that has one on screen."""

CHANGES_SYSTEM = """\
To change the board:
- add_to_board, update_board_items, delete_board_items, update_desmos_graph. \
What you add is marked as yours, and the student can undo it.
- Use kind "math" (LaTeX) for formulas, "note" for short comments, and place \
things next to what they are about (`near` an item's id). Do not cover the \
student's work. Add a little at a time.
- To show a method, add a "steps" item with your lines (and reasons); the \
student sees each line checked. To fix or extend a student's steps, \
update_board_items with "steps" -- the whole list, in order, each line they \
already have given with its id so their typing in it is kept; a line you \
leave out is removed.
- For inequalities and intervals, add a "numberline" item.\
"""
"""What a tutor is told about changing the board, when it may."""

CHANGE_TOOLS = ("add_to_board", "update_board_items", "delete_board_items", "update_desmos_graph")
"""The tools that change the student's board."""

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

_STEPS = {
    "type": "array",
    "description": "Worked steps, in order. On update: the whole list; give an existing line's id to keep it.",
    "items": {
        "type": "object",
        "properties": {
            "id": {"type": "string", "description": "An existing line's id (from the board description)."},
            "latex": {"type": "string", "description": "The line, in LaTeX: 2x + 3 = 7, = x^2 + 6x + 9, x > -3."},
            "why": {"type": "string", "description": "A short reason: 'subtract 3 from both sides'."},
        },
        "required": ["latex"],
    },
}

_POINTS = {
    "type": "array",
    "description": "Number line points. On update: the whole list; give an existing point's id to keep it.",
    "items": {
        "type": "object",
        "properties": {
            "id": {"type": "string"},
            "x": {"type": "number"},
            "open": {"type": "boolean", "description": "true: an open circle, the value not included."},
            "label": {"type": "string"},
        },
        "required": ["x"],
    },
}

_INTERVALS = {
    "type": "array",
    "description": "Number line intervals. On update: the whole list; give an existing interval's id to keep it.",
    "items": {
        "type": "object",
        "properties": {
            "id": {"type": "string"},
            "from": {"type": ["number", "null"], "description": "Left end; null runs off to -infinity."},
            "to": {"type": ["number", "null"], "description": "Right end; null runs off to +infinity."},
            "fromOpen": {"type": "boolean"},
            "toOpen": {"type": "boolean"},
        },
        "required": ["from", "to"],
    },
}

_FILE_PATH = {
    "file_path": {
        "type": "string",
        "description": "The board's path, as the question lists it. Needed when more than one board is on their screen.",
    },
}
"""Which board a tool means: optional, so an earlier call without it, replayed, is still a call."""

_PLACE = {
    "near": {"type": "string", "description": "Id of a board item to put this next to."},
    "side": {"type": "string", "enum": ["right", "below", "left", "above"]},
    "x": {"type": "number"},
    "y": {"type": "number"},
}

TOOLS: list[Tool] = [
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
    Tool(
        name="read_board",
        description=(
            "The board as it was when the student asked: a description of every item on it (JSON: "
            "id, kind, position, content). With picture: true, also the picture of the whole board "
            "taken then -- the only way to read handwriting."
        ),
        input_schema={
            "type": "object",
            "properties": {
                **_FILE_PATH,
                "picture": {
                    "type": "boolean",
                    "description": "Also the picture of the board taken when they asked. Default false.",
                },
            },
        },
    ),
    Tool(
        name="view_board",
        description="Look at the board as it is now, after you or they changed it: the description of every item, and a fresh picture.",
        input_schema={"type": "object", "properties": {**_FILE_PATH}},
    ),
    Tool(
        name="add_to_board",
        description=(
            "Add things to the student's board. Kinds: math (latex), note (text, a sticky note), "
            "text, rect/ellipse (with optional text), arrow (from/to item ids), desmos (expressions, "
            "viewport, title -- a live graph), image (a figure id from run_python), steps (worked steps: "
            "lines of LaTeX with reasons, each checked against the one before), numberline (min, max, "
            "step, variable, points, intervals). Offered to the student to apply, unless they let you "
            "change their files without asking: the result says which, and has the new ids once made."
        ),
        input_schema={
            "type": "object",
            "properties": {
                **_FILE_PATH,
                "items": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "kind": {
                                "type": "string",
                                "enum": ["math", "note", "text", "rect", "ellipse", "arrow", "desmos", "image", "steps", "numberline"],
                            },
                            "steps": _STEPS,
                            "min": {"type": "number", "description": "numberline: left end"},
                            "max": {"type": "number", "description": "numberline: right end"},
                            "step": {"type": "number", "description": "numberline: tick spacing"},
                            "variable": {"type": "string", "description": "numberline: the letter, e.g. x"},
                            "points": _POINTS,
                            "intervals": _INTERVALS,
                            "latex": {"type": "string"},
                            "text": {"type": "string"},
                            "expressions": {"type": "array", "items": _EXPRESSION},
                            "viewport": _VIEWPORT,
                            "title": {"type": "string"},
                            "image": {"type": "string", "description": "A figure id from run_python."},
                            "caption": {"type": "string"},
                            "from": {"type": "string", "description": "Arrow start: an item id."},
                            "to": {"type": "string", "description": "Arrow end: an item id."},
                            "color": {
                                "type": "string",
                                "enum": ["black", "grey", "violet", "light-violet", "blue", "light-blue", "yellow", "orange", "green", "light-green", "light-red", "red"],
                            },
                            "w": {"type": "number"},
                            "h": {"type": "number"},
                            **_PLACE,
                        },
                        "required": ["kind"],
                    },
                }
            },
            "required": ["items"],
        },
    ),
    Tool(
        name="update_board_items",
        description=(
            "Change items on the board: their text or LaTeX, color, position or size; a steps item's "
            "lines (steps); a numberline's points, intervals and range. Offered to the student to apply, "
            "unless they let you change their files without asking: the result says which."
        ),
        input_schema={
            "type": "object",
            "properties": {
                **_FILE_PATH,
                "changes": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": {"type": "string"},
                            "text": {"type": "string"},
                            "latex": {"type": "string"},
                            "title": {"type": "string"},
                            "color": {"type": "string"},
                            "x": {"type": "number"},
                            "y": {"type": "number"},
                            "w": {"type": "number"},
                            "h": {"type": "number"},
                            "steps": _STEPS,
                            "points": _POINTS,
                            "intervals": _INTERVALS,
                            "min": {"type": "number"},
                            "max": {"type": "number"},
                            "step": {"type": "number"},
                            "variable": {"type": "string"},
                        },
                        "required": ["id"],
                    },
                }
            },
            "required": ["changes"],
        },
    ),
    Tool(
        name="delete_board_items",
        description=(
            "Remove items from the board. Only remove the student's own work if they asked you to. "
            "Offered to the student to apply, unless they let you change their files without asking."
        ),
        input_schema={
            "type": "object",
            "properties": {**_FILE_PATH, "ids": {"type": "array", "items": {"type": "string"}}},
            "required": ["ids"],
        },
    ),
    Tool(
        name="update_desmos_graph",
        description=(
            "Change a Desmos graph that is on the board: expressions with an existing id are replaced, "
            "new ones added, `remove` deletes by id, `viewport` moves the view, `replace` starts from empty. "
            "Offered to the student to apply, unless they let you change their files without asking."
        ),
        input_schema={
            "type": "object",
            "properties": {
                **_FILE_PATH,
                "id": {"type": "string", "description": "The graph's board item id."},
                "expressions": {"type": "array", "items": _EXPRESSION},
                "remove": {"type": "array", "items": {"type": "string"}},
                "viewport": _VIEWPORT,
                "replace": {"type": "boolean"},
            },
            "required": ["id"],
        },
    ),
]


def kit(changes: bool) -> Kit:
    """The board's tools, and what the tutor is told about them: with the
    ones that change the board, or without."""
    if changes:
        return Kit(system=f"{SYSTEM}\n\n{CHANGES_SYSTEM}", tools=tuple(TOOLS))
    return Kit(system=SYSTEM, tools=tuple(tool for tool in TOOLS if tool.name not in CHANGE_TOOLS))


MOST_BOARD_CHARACTERS = 40_000
"""How much of the board's items `read_board` answers with, in characters."""


def describe_board(path: str, summary: dict[str, Any]) -> str:
    """What `read_board` answers with: every item on the board, as the
    question carried it. Named by its whole path, as the question lists it:
    two boards on screen may share a name."""
    body = json.dumps(summary, ensure_ascii=False, separators=(",", ":"))
    if len(body) > MOST_BOARD_CHARACTERS:
        body = body[:MOST_BOARD_CHARACTERS] + "…(cut)"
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
