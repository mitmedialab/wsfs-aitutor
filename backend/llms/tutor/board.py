"""The tutor with a whiteboard: what it is told, and what it can do.

Everything here is used ONLY when a question arrives with a board
(`Asking.board`). A question without one never reaches this file, which is how
the coding tutor everybody else uses stays exactly as it was.

The tools are carried out in two places:

  SERVER   `show_graph` -- nothing to do but say it was shown; the browser
           draws the graph from the call itself.
  BROWSER  everything else -- the board lives in the browser (tldraw, synced
           through its collaboration room) and so does Python (Pyodide). The call goes to
           the browser in the answer stream, and the answer waits for the
           browser to post the result back. See `Tutoring.start_with_tools`.
"""

from __future__ import annotations

import json
from typing import Any

from llms.providers.base import Tool

SERVER_TOOLS = {"show_graph"}

CHANGES_ASKED = """\
THE STUDENT'S FILES ARE THEIRS TO CHANGE. Unless they have let you change \
their files without asking, each change you call for is offered to them as a \
card with Apply and Dismiss, and the tool's result says so: nothing has \
changed until they press Apply, and you will see whether they did in what is \
open with their next message. Do not build on an offered change (a new \
item's id, a line you added) before then. When the result says the change \
was made, it was. Either way, never tell them something is done unless the \
result said it was made; when it was offered, say in a sentence what you \
suggest and that they can apply it.\
"""

BOARD_SYSTEM = f"""\
THIS STUDENT IS WORKING ON A WHITEBOARD, and the subject is mathematics \
(calculus, most often). The board is a shared canvas: they write and draw on \
it by hand, and it can hold typeset math, sticky notes, live Desmos graphs, \
WORKED STEPS (lines of math, each checked automatically against the line \
before) and NUMBER LINES (points and intervals, each interval also written as \
an inequality and in interval notation). \
With each question you are given a description of everything on the board \
(JSON, with each item's id, kind, position and content) and a picture of it. \
Handwriting is only in the picture -- read it carefully.

You can act, with tools:
- show_graph: an interactive Desmos graph in the chat. Use it whenever a \
picture builds intuition (a function and its derivative, a tangent line, a \
Riemann sum, a slider for a parameter). The student can drag sliders and add \
it to their board.
- run_python: run Python (numpy, sympy, matplotlib) to make a figure or \
check a computation. Prefer show_graph for anything Desmos can draw; use \
Python for what it cannot (a table of values, a numeric check, a plot Desmos \
cannot do). Figures are shown with plt.show().
- view_board: look at the board again (after you or they changed it).
- add_to_board, update_board_items, delete_board_items, update_desmos_graph: \
change the board. What you add is marked as yours, and the student can undo it.

{CHANGES_ASKED}

How to teach here:
- Help with what is on the board, whatever the course is otherwise about. \
Do not remark on the subject being different from the course.
- Be a tutor, not an answer key. Ask what they think, point at the step that \
went wrong, give the next hint rather than the whole solution -- unless they \
are clearly stuck after trying.
- Write math in the chat with LaTeX between $...$ (inline) or $$...$$ (display).
- On the board, use kind "math" (LaTeX) for formulas, "note" for short \
comments, and place things next to what they are about (`near` an item's id). \
Do not cover the student's work. Add a little at a time.
- Do not describe the ids, coordinates or JSON to the student; talk about \
what is on the board the way a person would ("your second line", "the graph").
- Keep chat replies short. A graph or a line on the board often says it better.

Worked steps and number lines:
- In the description, each line of a "steps" item has its LaTeX, its reason \
("why"), and "check": the checker's verdict against the line before -- ✓, \
✗ with what is wrong (e.g. "loses a solution: x = 0", "at x = 0: the line \
before is true, this is false"), ⚠ (follows, but adds a solution or holds \
only where defined), or ? (it could not tell -- then check it yourself). \
Use it: point the student at the first ✗ and ask about it, rather than \
redoing their work. Do not trust ✓ past what it says -- it checks each step \
numerically, against the line before only.
- To show a method, add a "steps" item with your lines (and reasons); the \
student sees each line checked. To fix or extend a student's steps, \
update_board_items with "steps" -- the whole list, in order, each line they \
already have given with its id so their typing in it is kept; a line you \
leave out is removed.
- For inequalities and intervals, a "numberline" item: points (open = not \
included) and intervals (from/to, null for a ray running off that end).\
"""

_EXPRESSION = {
    "type": "object",
    "properties": {
        "id": {"type": "string", "description": "Stable id, to change it later."},
        "latex": {
            "type": "string",
            "description": "Desmos LaTeX: y=x^2, f(x)=\\sin(x), a=1 (a slider), (1,2) (a point), y=f'(a)(x-a)+f(a).",
        },
        "color": {"type": "string", "description": "A CSS colour, e.g. #c74440."},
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
        name="run_python",
        description=(
            "Run Python in the student's browser (Pyodide: numpy, sympy, matplotlib available) "
            "to make a figure or check a computation. Show figures with plt.show(). You get back "
            "what it printed and the figures. The student sees the figures in the chat, with the "
            "code folded away, and can add a figure to their board; you can too (add_to_board, "
            "kind 'image', image = the figure id you are given)."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "code": {"type": "string"},
                "caption": {"type": "string", "description": "What the figure shows, in a few words."},
            },
            "required": ["code", "caption"],
        },
    ),
    Tool(
        name="view_board",
        description="Look at the board as it is now: the description of every item, and a picture.",
        input_schema={"type": "object", "properties": {}},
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
            "Change items on the board: their text or LaTeX, colour, position or size; a steps item's "
            "lines (steps); a numberline's points, intervals and range. Offered to the student to apply, "
            "unless they let you change their files without asking: the result says which."
        ),
        input_schema={
            "type": "object",
            "properties": {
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
            "properties": {"ids": {"type": "array", "items": {"type": "string"}}},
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


def describe_board(path: str, summary: dict[str, Any], has_picture: bool) -> str:
    """What the model reads about the board with a question."""
    name = path.rsplit("/", 1)[-1] or "the board"
    body = json.dumps(summary, ensure_ascii=False, separators=(",", ":"))
    if len(body) > 40_000:
        body = body[:40_000] + "…(cut)"
    picture = (
        " A picture of the whole board is attached."
        if has_picture
        else " The board is empty."
    )
    return (
        f"The student has the whiteboard `{name}` open.{picture}\n"
        f"Everything on it (viewport = what they are looking at right now):\n"
        f"```json\n{body}\n```"
    )


def shown_graph(arguments: dict[str, Any]) -> dict[str, Any]:
    """`show_graph`, done: there is nothing to do but say so."""
    return {
        "ok": True,
        "text": "Shown to the student in the chat as an interactive Desmos graph. "
        "They can add it to their board.",
        "images": [],
        "data": None,
    }
